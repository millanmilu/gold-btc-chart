"""Backfill holes between stored BTC one-minute candles from exchange history."""

from datetime import datetime, timezone

from backend.data.btc import fetch_btc_data
from backend.data.database import init_db, load_intraday_candles, save_intraday_candles

PAGE_SIZE = 1000


def missing_windows():
    stored = load_intraday_candles("BTC", "1m")
    if stored is None:
        return []
    dates = stored["date"].tolist()
    return [(left + 60, right) for left, right in zip(dates, dates[1:]) if right - left > 60]


def repair():
    init_db()
    inserted = 0
    for start, end in missing_windows():
        cursor = end
        while cursor > start:
            before = datetime.fromtimestamp(cursor, tz=timezone.utc)
            limit = min(PAGE_SIZE, (cursor - start) // 60)
            page = fetch_btc_data(interval="1m", end=before, limit=limit)
            if page is None or page.empty:
                print(f"Provider unavailable before {before.isoformat()}", flush=True)
                break
            rows = page.loc[page["date"].between(start, cursor - 60)]
            if rows.empty:
                print(f"No matching candles before {before.isoformat()}", flush=True)
                break
            source = page.attrs.get("data_source", "unknown")
            inserted += save_intraday_candles("BTC", "1m", rows, source=source)
            cursor = int(rows["date"].iloc[0])
        print(f"Repaired through {datetime.fromtimestamp(cursor, tz=timezone.utc).isoformat()}; "
              f"{inserted} candles saved so far", flush=True)
    remaining = sum((end - start) // 60 for start, end in missing_windows())
    print(f"Remaining missing candles: {remaining}", flush=True)
    return 1 if remaining else 0


if __name__ == "__main__":
    raise SystemExit(repair())
