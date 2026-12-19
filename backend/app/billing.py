from datetime import date, timedelta


def initial_anchor(cycle: str, start: date, renewal: date | None, anchor: int | None = None) -> int | None:
    if cycle not in ("month", "year"):
        return None
    if anchor is not None and (not isinstance(anchor, int) or isinstance(anchor, bool) or not 1 <= anchor <= 31):
        raise ValueError("锚定日必须为 1–31")
    if anchor is not None:
        return anchor
    if renewal and renewal.day != min(start.day, _days_in_month(renewal.year, renewal.month)):
        return renewal.day
    return start.day


def updated_anchor(sub, changes: dict) -> int | None:
    cycle = changes.get("cycle", sub.cycle)
    renewal = changes.get("next_renewal_date", sub.next_renewal_date)
    if cycle not in ("month", "year"):
        return None
    if sub.cycle in ("month", "year") and renewal == sub.next_renewal_date:
        return sub.billing_anchor_day
    # 同步从原到期日顺推的续费时，短月仍沿用用户此前选定的日期。
    if (changes.get("last_renewed_at") and changes["last_renewed_at"] != sub.last_renewed_at
            and changes.get("start_date") == sub.start_date and cycle == sub.cycle
            and sub.next_renewal_date and changes.get("billing_anchor_day") == sub.billing_anchor_day
            and renewal == add_cycle(sub.next_renewal_date, cycle, sub.cycle_count, sub.billing_anchor_day)):
        return sub.billing_anchor_day
    return initial_anchor(cycle, changes.get("start_date") or sub.start_date, renewal)


def add_cycle(d: date, cycle: str, count: int, anchor_day: int | None = None) -> date:
    """在日期 d 上加 count 个 cycle 周期。"""
    count = max(1, count)
    if cycle == "day":
        return d + timedelta(days=count)
    if cycle == "week":
        return d + timedelta(weeks=count)
    if cycle == "month":
        return _add_months(d, count, anchor_day)
    if cycle == "year":
        return _add_months(d, count * 12, anchor_day)
    return _add_months(d, count, anchor_day)  # 默认按月


def _add_months(d: date, months: int, anchor_day: int | None = None) -> date:
    month_index = d.month - 1 + months
    year = d.year + month_index // 12
    month = month_index % 12 + 1
    # 处理月末（如 1/31 + 1 月 -> 2/28）
    day = min(anchor_day or d.day, _days_in_month(year, month))
    return date(year, month, day)


def _days_in_month(year: int, month: int) -> int:
    if month == 12:
        return 31
    nxt = date(year, month + 1, 1)
    return (nxt - date(year, month, 1)).days


def compute_next_renewal(start: date, cycle: str, count: int, today: date | None = None, anchor_day: int | None = None) -> date:
    """从 start 起按周期推进，返回今天之后（含今天）的下一个续费日。"""
    today = today or date.today()
    nxt = start
    guard = 0
    while nxt < today and guard < 1000:
        nxt = add_cycle(nxt, cycle, count, anchor_day)
        guard += 1
    return nxt
