// BOS-3564 criterion 2: run the suite with the system clock moved ahead, to prove no test holds a date that expires.
// Usage: node --import ./test/helpers/clock-ahead.mjs ./node_modules/vitest/vitest.mjs run <files>
// The offset comes from CLOCK_AHEAD_DAYS (default 90). Set in UTC, so a test that reads the day in UTC sees the moved day.
const DAYS = Number(process.env.CLOCK_AHEAD_DAYS ?? 90);
const RealDate = globalThis.Date;
const offset = DAYS * 86_400_000;
const shifted = () => RealDate.now() + offset;

class AheadDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(shifted());
    else super(...args);
  }
  static now() {
    return shifted();
  }
}

globalThis.Date = AheadDate;
