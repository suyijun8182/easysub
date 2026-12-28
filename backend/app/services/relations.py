"""订阅关联的可见范围和写入校验。"""
from fastapi import HTTPException
from sqlalchemy import or_, select

from app.models import Bundle, Category, PaymentMethod
from app.schemas import SubscriptionOut, UserOut

FIELDS = {"category_id": Category, "payment_method_id": PaymentMethod, "bundle_id": Bundle}


def visible_to(model, user_id):
    own = model.user_id == user_id
    if model in (Category, PaymentMethod):
        return or_(own, model.user_id.is_(None) & model.is_system.is_(True))
    return own


def category_names(db, user_id):
    return dict(db.execute(select(Category.id, Category.name).where(visible_to(Category, user_id))).all())


class Relations:
    """一次请求内按需加载各类可用编号，避免按订阅逐条查询。"""

    def __init__(self, db, user):
        self.db = db
        self.user = user
        self._ids = {}

    def ids(self, model):
        if model not in self._ids:
            self._ids[model] = set(self.db.scalars(select(model.id).where(visible_to(model, self.user.id))))
        return self._ids[model]

    def validate(self, values, current=None):
        for field, model in FIELDS.items():
            value = values.get(field)
            if value is None or (current is not None and value == getattr(current, field)):
                continue
            if value not in self.ids(model):
                self._invalid()
        order = values.get("category_order")
        if order and not self.ids(Category).issuperset(order):
            self._invalid()

    def _invalid(self):
        message = {
            "en": "The selected category, payment method or bundle is unavailable.",
            "ru": "Выбранная категория, способ оплаты или пакет недоступны.",
        }.get(self.user.locale, "所选分类、付款方式或捆绑包不可用")
        raise HTTPException(400, message)

    def subscription_out(self, sub):
        out = SubscriptionOut.model_validate(sub)
        for field, model in FIELDS.items():
            value = getattr(out, field)
            if value is not None and value not in self.ids(model):
                setattr(out, field, None)
        return out

    def user_out(self):
        out = UserOut.model_validate(self.user)
        if out.category_order:
            out.category_order = [i for i in out.category_order if i in self.ids(Category)]
        return out
