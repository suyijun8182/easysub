"""数据备份与恢复：导出/导入数据。

应对场景：重新部署后数据丢失。用户可随时把自己的订阅及自定义分类/付款方式/
捆绑包/货币导出为一个 JSON 文件离线保存，重装后再导入恢复。
普通用户只能导出/导入自己的数据；管理员还可整站备份/恢复全部成员的数据。
"""
from datetime import date, datetime
import math
import secrets

import pyotp

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from app.backup_crypto import encrypt_backup, decrypt_backup
from app import activity
from app.config import settings
from app.billing import compute_next_renewal, initial_anchor
from app.database import get_db
from app.deps import get_admin_user, get_current_user
from app.models import Bundle, Category, Currency, ExchangeRate, NotificationLog, PaymentMethod, Subscription, User, new_auth_version
from app.schemas import SubscriptionIn
from app.security import hash_password
from app.services import notify
from app.services.relations import visible_to

router = APIRouter(prefix="/api/backup", tags=["backup"])

EXPORT_VERSION = 1


def _sub_dict(s: Subscription, allowed: dict) -> dict:
    return {
        "name": s.name,
        "plan": s.plan,
        "icon": s.icon,
        "url": s.url,
        "notes": s.notes,
        "remark": s.remark,
        "ipv4": s.ipv4,
        "ipv6": s.ipv6,
        **{key: getattr(s, key) if getattr(s, key) in ids else None for key, ids in allowed.items()},
        "amount": s.amount,
        "currency": s.currency,
        "billing_type": s.billing_type,
        "cycle": s.cycle,
        "cycle_count": s.cycle_count,
        "start_date": s.start_date.isoformat() if s.start_date else None,
        "next_renewal_date": s.next_renewal_date.isoformat() if s.next_renewal_date else None,
        "billing_anchor_day": s.billing_anchor_day,
        "end_date": s.end_date.isoformat() if s.end_date else None,
        "last_renewed_at": s.last_renewed_at.isoformat() if s.last_renewed_at else None,
        "is_active": s.is_active,
        "auto_renew": s.auto_renew,
        "show_in_calendar": s.show_in_calendar,
        "sort": s.sort,
        "family_members": s.family_members,
        "remind_days_before": s.remind_days_before,
        "trial_end": s.trial_end.isoformat() if s.trial_end else None,
        "cancel_by": s.cancel_by.isoformat() if s.cancel_by else None,
        "card_last4": s.card_last4,
        "card_expiry": s.card_expiry,
        "created_at": s.created_at.isoformat() if s.created_at else None,
    }


def _collect_entities(db: Session, user: User) -> dict:
    """汇总某用户的订阅及其依赖实体（分类/付款方式/捆绑包/自定义货币）。

    关键修复：订阅可能挂在「系统预置分类」（is_system=True, user_id=None）下，
    旧逻辑只导出 user_id == 当前用户 的分类，导致这些订阅在恢复时分类丢失。
    这里额外把订阅实际引用到的分类/付款方式（含系统预置的）一并导出，
    恢复端按名称匹配即可正确还原到重新种子化后的系统分类上。
    """
    subs = db.scalars(select(Subscription).where(Subscription.user_id == user.id)).all()
    used_cat_ids = {s.category_id for s in subs if s.category_id} | set(user.category_order or [])
    used_pm_ids = {s.payment_method_id for s in subs if s.payment_method_id}

    cats = db.scalars(
        select(Category).where(
            visible_to(Category, user.id),
            or_(Category.user_id == user.id, Category.id.in_(used_cat_ids))
        )
    ).all()
    pms = db.scalars(
        select(PaymentMethod).where(
            visible_to(PaymentMethod, user.id),
            or_(PaymentMethod.user_id == user.id, PaymentMethod.id.in_(used_pm_ids))
        )
    ).all()
    bundles = db.scalars(select(Bundle).where(Bundle.user_id == user.id)).all()
    allowed = {
        "category_id": {c.id for c in cats},
        "payment_method_id": {p.id for p in pms},
        "bundle_id": {b.id for b in bundles},
    }
    currencies = db.scalars(
        select(Currency).where(Currency.is_custom.is_(True), Currency.user_id == user.id)
    ).all()
    rate_base = settings.exchange_api_base.upper()
    private_codes = select(Currency.code).where(Currency.is_custom.is_(True), Currency.user_id != user.id)
    rates = db.scalars(select(ExchangeRate).where(
        ExchangeRate.base == rate_base, ExchangeRate.quote.not_in(private_codes)
    )).all()

    return {
        "categories": [
            {
                "id": c.id, "name": c.name, "icon": c.icon, "color": c.color,
                "sort": c.sort, "is_system": c.is_system,
            }
            for c in cats
        ],
        "payment_methods": [
            {"id": p.id, "name": p.name, "icon": p.icon, "is_system": p.is_system}
            for p in pms
        ],
        "bundles": [{"id": b.id, "name": b.name, "note": b.note} for b in bundles],
        "currencies": [
            {"code": c.code, "name": c.name, "symbol": c.symbol} for c in currencies
        ],
        "subscriptions": [_sub_dict(s, allowed) for s in subs],
        "rate_base": rate_base,
        "rates": {r.quote: r.rate for r in rates},
    }


def _import_failed(db: Session, e: Exception, user: User):
    """导入出错：回滚并把真实原因返回给前端、写入实时日志。

    debug19：数据库报错原先以 500 纯文本返回，前端拿不到 detail，只能显示
    「导入失败：文件格式不正确」，真实原因被掩盖。
    """
    db.rollback()
    reason = f"{type(e).__name__}: {(str(e).splitlines() or [''])[0][:300]}"
    activity.log("backup.import", f"导入失败：{reason}", user=user, level="error")
    raise HTTPException(500, f"导入失败（未做任何更改）：{reason}")


def _s(v, n: int):
    """字符串按列宽截断：MySQL 严格模式下超长会直接报错（SQLite 不检查，本地测不出）。"""
    return v[:n] if isinstance(v, str) else v


class _BackupSubscription(SubscriptionIn):
    """仅要求 v1 备份已有的核心账单字段。

    系统能存下的值（如 CSV 导入的非标准周期）必须能恢复，否则一条旧记录会让整份备份作废。
    """
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    name: str
    amount: float
    currency: str
    billing_type: str
    cycle: str
    cycle_count: int = Field(le=2**31 - 1)
    start_date: date
    last_renewed_at: date | None = None
    created_at: datetime | None = None
    sort: int = 0

    @field_validator("start_date", "next_renewal_date", "end_date", "last_renewed_at",
                     "trial_end", "cancel_by", "created_at", mode="before")
    @classmethod
    def parse_iso(cls, value, info):
        if isinstance(value, str):
            return (datetime if info.field_name == "created_at" else date).fromisoformat(value)
        return value


def _invalid_backup(locale: str, path: str):
    message = {
        "en": "Invalid backup data. No changes were made.",
        "ru": "Некорректные данные резервной копии. Изменения не внесены.",
    }.get(locale, "备份数据无效，原数据未更改。")
    raise HTTPException(400, f"{path} — {message}")


def _checked_block(block: dict, locale: str, path: str = "") -> dict:
    if not isinstance(block, dict) or ("user" in block and not isinstance(block["user"], dict)):
        _invalid_backup(locale, path + "user")
    if not isinstance(block.get("subscriptions"), list):
        _invalid_backup(locale, path + "subscriptions")
    subs = []
    for i, row in enumerate(block["subscriptions"]):
        location = f"{path}subscriptions[{i}]"
        try:
            sub = _BackupSubscription.model_validate(row)
            sub.cycle_count = max(1, sub.cycle_count)  # 与 billing.add_cycle 的处理一致
            if "billing_anchor_day" not in sub.model_fields_set or sub.billing_anchor_day is not None:
                sub.billing_anchor_day = initial_anchor(sub.cycle, sub.start_date, sub.next_renewal_date, sub.billing_anchor_day)
            if sub.billing_type == "one_time":
                sub.next_renewal_date = None
            elif not sub.next_renewal_date:
                sub.next_renewal_date = compute_next_renewal(
                    sub.start_date, sub.cycle, sub.cycle_count, anchor_day=sub.billing_anchor_day
                )
        except ValidationError as exc:
            fields = exc.errors(include_input=False)[0]["loc"]
            _invalid_backup(locale, location + "".join(f".{field}" for field in fields))
        except (ValueError, OverflowError):
            _invalid_backup(locale, location)
        subs.append(sub.model_dump())
    return {**block, "subscriptions": subs}


def _restore_entities(db: Session, user: User, data: dict, replace: bool) -> int:
    """把一份导出数据恢复到指定用户名下，返回导入的订阅数（不提交事务）。

    自定义分类/付款方式/捆绑包按名称匹配现有实体（含系统预置），缺失才新建。
    """
    from app.services.sync import lock_account, reset_generation
    lock_account(db, user.id)
    if replace:
        reset_generation(db, user.id)

    if replace:
        # 先清通知记录，否则有过提醒的订阅受外键约束删不掉（debug17）
        db.execute(delete(NotificationLog).where(NotificationLog.user_id == user.id))
        for s in db.scalars(
            select(Subscription).where(Subscription.user_id == user.id)
        ).all():
            db.delete(s)
        db.flush()

    # 现有可用实体（当前用户的 + 系统预置的），按名称去重，避免重复创建
    existing_cats = {
        c.name: c
        for c in db.scalars(
            select(Category).where(visible_to(Category, user.id))
        ).all()
    }
    existing_pms = {
        p.name: p
        for p in db.scalars(
            select(PaymentMethod).where(visible_to(PaymentMethod, user.id))
        ).all()
    }
    existing_bundles = {
        b.name: b
        for b in db.scalars(select(Bundle).where(Bundle.user_id == user.id)).all()
    }

    cat_map: dict[int, int] = {}
    pm_map: dict[int, int] = {}
    bundle_map: dict[int, int] = {}

    for c in data.get("categories", []) or []:
        name = c.get("name")
        if not name:
            continue
        target = existing_cats.get(name)
        if not target:
            target = Category(
                name=_s(name, 64), icon=_s(c.get("icon"), 128), color=_s(c.get("color"), 16),
                sort=c.get("sort", 0), user_id=user.id, is_system=False,
            )
            db.add(target)
            db.flush()
            existing_cats[name] = target
        if c.get("id") is not None:
            cat_map[c["id"]] = target.id

    for p in data.get("payment_methods", []) or []:
        name = p.get("name")
        if not name:
            continue
        target = existing_pms.get(name)
        if not target:
            target = PaymentMethod(name=_s(name, 64), icon=_s(p.get("icon"), 128), user_id=user.id, is_system=False)
            db.add(target)
            db.flush()
            existing_pms[name] = target
        if p.get("id") is not None:
            pm_map[p["id"]] = target.id

    for b in data.get("bundles", []) or []:
        name = b.get("name")
        if not name:
            continue
        target = existing_bundles.get(name)
        if not target:
            target = Bundle(name=_s(name, 128), note=_s(b.get("note"), 255), user_id=user.id)
            db.add(target)
            db.flush()
            existing_bundles[name] = target
        if b.get("id") is not None:
            bundle_map[b["id"]] = target.id

    for cu in data.get("currencies", []) or []:
        code = (cu.get("code") or "").upper()
        if code and not db.get(Currency, code):
            db.add(
                Currency(
                    code=code, name=cu.get("name", code), symbol=cu.get("symbol", ""),
                    is_custom=True, user_id=user.id,
                )
            )
    db.flush()

    count = 0
    if data.get("rates"):
        if data.get("rate_base") != settings.exchange_api_base.upper():
            raise ValueError("备份汇率基准与服务器不同，请先转换汇率")
        for code, rate in data["rates"].items():
            currency = db.get(Currency, code)
            if not currency or not currency.is_custom or currency.user_id != user.id:
                continue
            if not isinstance(rate, (int, float)) or not math.isfinite(rate) or rate <= 0:
                raise ValueError("备份汇率无效")
            existing_rate = db.scalar(select(ExchangeRate).where(ExchangeRate.base == data["rate_base"], ExchangeRate.quote == code))
            if existing_rate:
                existing_rate.rate = rate
            else:
                db.add(ExchangeRate(base=data["rate_base"], quote=code, rate=rate))
    for s in data["subscriptions"]:
        sub = Subscription(
            user_id=user.id,
            name=_s(s["name"].strip() or "导入订阅", 128),
            plan=_s(s.get("plan"), 128),
            icon=_s(s.get("icon"), 512),
            url=_s(s.get("url"), 512),
            notes=s.get("notes"),
            remark=_s(s.get("remark"), 255),
            ipv4=_s(s.get("ipv4"), 64),
            ipv6=_s(s.get("ipv6"), 64),
            category_id=cat_map.get(s.get("category_id")),
            payment_method_id=pm_map.get(s.get("payment_method_id")),
            bundle_id=bundle_map.get(s.get("bundle_id")),
            amount=s["amount"],
            currency=_s(s["currency"].strip() or user.base_currency, 8),
            billing_type=s["billing_type"],
            cycle=s["cycle"],
            cycle_count=s["cycle_count"],
            start_date=s["start_date"],
            next_renewal_date=s["next_renewal_date"],
            billing_anchor_day=s["billing_anchor_day"],
            end_date=s["end_date"],
            last_renewed_at=s["last_renewed_at"],
            is_active=s.get("is_active", True),
            auto_renew=s.get("auto_renew", True),
            show_in_calendar=s.get("show_in_calendar", True),
            sort=s.get("sort", 0) or 0,
            family_members=s.get("family_members"),
            remind_days_before=s.get("remind_days_before", "7,6,5,4,3,2,1") or "7,6,5,4,3,2,1",
            trial_end=s["trial_end"],
            cancel_by=s["cancel_by"],
            card_last4=_s(s.get("card_last4"), 8),
            card_expiry=_s(s.get("card_expiry"), 7),
        )
        if s.get("created_at"):
            sub.created_at = s["created_at"]
        db.add(sub)
        count += 1

    meta = data.get("user") or {}
    for field in ("monthly_budget", "notify_settings", "base_currency", "locale", "theme"):
        if field in meta:
            setattr(user, field, meta[field])
    if "category_order" in meta:
        user.category_order = [cat_map[i] for i in meta["category_order"] or [] if i in cat_map]
    return count


# --------------------------------------------------------------------------- #
# 单用户：导出 / 导入自己的数据
# --------------------------------------------------------------------------- #
def _export_order(user, entities):
    if not user.category_order:
        return user.category_order
    ids = {c["id"] for c in entities["categories"]}
    return [i for i in user.category_order if i in ids]


@router.get("/export")
def export_data(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """导出当前用户的全部数据为 JSON。"""
    entities = _collect_entities(db, user)
    return {
        "export_version": EXPORT_VERSION,
        "app": "EasySub",
        "exported_at": datetime.utcnow().isoformat(timespec="seconds"),
        "user": {
            "username": user.username,
            "base_currency": user.base_currency,
            "locale": user.locale,
            "theme": user.theme,
            "notify_config": notify.load_config(user),
            "monthly_budget": user.monthly_budget,
            "notify_settings": user.notify_settings,
            "category_order": _export_order(user, entities),
        },
        **entities,
    }


class ImportIn(BaseModel):
    data: dict
    replace: bool = False  # True：导入前先清空当前用户的全部订阅


@router.post("/import")
def import_data(
    payload: ImportIn,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """从导出的 JSON 恢复数据。自定义分类/付款方式/捆绑包按名称匹配，缺失则新建。"""
    data = payload.data or {}
    if not isinstance(data.get("subscriptions"), list) and isinstance(data.get("users"), list):
        raise HTTPException(400, "这是整站备份文件，请到下方「整站备份与恢复」中导入")
    data = _checked_block(data, user.locale)

    try:
        count = _restore_entities(db, user, data, payload.replace)
        # 恢复通知渠道配置（旧备份无此字段则跳过，保证向后兼容）
        udata = data.get("user") or {}
        if isinstance(udata.get("notify_config"), dict):
            notify.apply_config(user, udata["notify_config"])
        db.commit()
    except Exception as e:  # noqa: BLE001
        _import_failed(db, e, user)
    activity.log("backup.import", f"导入恢复了 {count} 个订阅", user=user)
    return {"ok": True, "imported": count}


# --------------------------------------------------------------------------- #
# 管理员：整站备份 / 恢复全部成员的数据
# --------------------------------------------------------------------------- #
def _user_meta(u: User, entities: dict) -> dict:
    """整站备份才导出账户信息（含密码哈希，便于完整还原账号）。仅管理员可访问。"""
    return {
        "username": u.username,
        "email": u.email,
        "password_hash": u.password_hash,
        "totp_enabled": u.totp_enabled,
        "totp_secret": u.totp_secret,
        "is_admin": u.is_admin,
        "is_active": u.is_active,
        "is_approved": u.is_approved,
        "email_verified": u.email_verified,
        "locale": u.locale,
        "theme": u.theme,
        "base_currency": u.base_currency,
        "category_order": _export_order(u, entities),
        "notify_config": notify.load_config(u),
        "monthly_budget": u.monthly_budget,
        "notify_settings": u.notify_settings,
    }


def build_full_backup(db: Session) -> dict:
    """构建整站备份数据（全部成员账户与数据）。供导出接口与定时自动备份共用。"""
    users = db.scalars(select(User).order_by(User.id)).all()
    payload_users = []
    for u in users:
        block = _collect_entities(db, u)
        block["user"] = _user_meta(u, block)
        payload_users.append(block)
    return {
        "export_version": EXPORT_VERSION,
        "app": "EasySub",
        "scope": "all",
        "exported_at": datetime.utcnow().isoformat(timespec="seconds"),
        "users": payload_users,
    }


class BackupPasswordIn(BaseModel):
    password: str = Field(min_length=12, max_length=1024)


@router.post("/export-all")
def export_all(body: BackupPasswordIn, admin: User = Depends(get_admin_user), db: Session = Depends(get_db)):
    """管理员：导出全部成员的账户与数据（整站备份）。"""
    payload = build_full_backup(db)
    activity.log(
        "backup.export_all", f"管理员导出整站备份（{len(payload['users'])} 个用户）", user=admin
    )
    try:
        return encrypt_backup(payload, body.password)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@router.get("/auto")
def list_auto_backups(admin: User = Depends(get_admin_user)):
    """管理员：查看服务器本地的每日自动备份文件列表。"""
    from app.services import autobackup  # 延迟导入避免循环
    return {"dir": autobackup.BACKUP_DIR, "keep": autobackup.KEEP, "enabled": len(settings.backup_password) >= 12, "files": autobackup.list_backups()}


@router.post("/auto/run")
def run_auto_backup_now(admin: User = Depends(get_admin_user)):
    """管理员：立即执行一次本地自动备份。"""
    from app.services import autobackup
    result = autobackup.run_auto_backup()
    activity.log("backup.auto_run", f"手动触发本地自动备份：{result}", user=admin)
    return result


class ImportAllIn(BaseModel):
    data: dict
    password: str | None = Field(default=None, max_length=1024)
    replace: bool = False  # True：每个用户导入前先清空其现有订阅


@router.post("/import-all")
def import_all(
    payload: ImportAllIn,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
):
    """管理员：从整站备份恢复全部成员数据。

    按用户名匹配现有账户；账户不存在则用备份中的账户信息（含密码哈希）新建。
    """
    data = payload.data or {}
    if "format" in data:
        try:
            data = decrypt_backup(data, payload.password)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
    if not isinstance(data, dict) or not isinstance(data.get("users"), list):
        raise HTTPException(400, "备份文件格式不正确：缺少 users（请使用整站备份文件）")

    users_in = []
    usernames = set()
    for i, raw in enumerate(data["users"]):
        block = _checked_block(raw, admin.locale, f"users[{i}].")
        meta = block.get("user") or {}
        username = meta.get("username")
        if not isinstance(username, str) or not username.strip() or username in usernames:
            _invalid_backup(admin.locale, f"users[{i}].user.username")
        usernames.add(username)
        if meta.get("totp_enabled"):
            try:
                pyotp.TOTP(meta["totp_secret"]).now()
            except Exception:
                raise HTTPException(400, "备份中的两步验证密钥无效，原数据未更改")
        users_in.append(block)

    try:
        created_users, total_subs = _restore_users(db, users_in, payload.replace)
        db.commit()
    except Exception as e:  # noqa: BLE001
        _import_failed(db, e, admin)
    activity.log(
        "backup.import_all",
        f"管理员恢复整站备份：新建 {created_users} 个用户，共导入 {total_subs} 个订阅",
        user=admin,
        level="warn",
    )
    return {"ok": True, "users": len(users_in), "created_users": created_users, "imported": total_subs}


def _restore_users(db: Session, users_in: list[dict], replace: bool) -> tuple[int, int]:
    existing_users = {u.username: u for u in db.scalars(select(User)).all()}
    from app.services.sync import lock_account
    targets = sorted(existing_users[ub["user"]["username"]].id for ub in users_in if ub["user"]["username"] in existing_users)
    for user_id in targets:
        lock_account(db, user_id)
    created_users = 0
    total_subs = 0

    for ub in users_in:
        meta = ub["user"]
        username = meta["username"]

        target = existing_users.get(username)
        if not target:
            # 新建账户：优先沿用备份的密码哈希，缺失则给一个需重置的占位密码
            pwd_hash = meta.get("password_hash") or hash_password(secrets.token_urlsafe(32))
            target = User(
                username=username,
                email=meta.get("email") or f"{username}@example.com",
                password_hash=pwd_hash,
                is_admin=bool(meta.get("is_admin", False)),
                is_active=bool(meta.get("is_active", True)),
                is_approved=bool(meta.get("is_approved", True)),
                email_verified=bool(meta.get("email_verified", True)),
                locale=meta.get("locale", "zh"),
                theme=meta.get("theme", "light"),
                base_currency=meta.get("base_currency", "CNY"),
            )
            db.add(target)
            db.flush()
            existing_users[username] = target
            created_users += 1
        else:
            target.auth_version = new_auth_version()

        lock_account(db, target.id)
        if "totp_enabled" in meta:
            target.totp_enabled = bool(meta["totp_enabled"])
            target.totp_secret = meta.get("totp_secret") if target.totp_enabled else None
        target.totp_pending_secret = None
        target.reset_code = None
        target.email_code = None
        # 恢复该用户的通知渠道配置（旧备份无此字段则跳过）
        if isinstance(meta.get("notify_config"), dict):
            notify.apply_config(target, meta["notify_config"])

        total_subs += _restore_entities(db, target, ub, replace)

    return created_users, total_subs
