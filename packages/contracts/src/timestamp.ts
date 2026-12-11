import { z } from "zod";

// Keep the existing wire forms accepted by public contracts and persisted validators.
// Qualified Zod 4 ISO datetimes require seconds and a colon in numeric offsets.
const date = z.regexes.date.source.slice(1, -1);
const time = "(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?";

export const TimestampDto = z.string().regex(new RegExp("^" + date + "T" + time + "Z$")).meta({ format: "date-time" });
export const OffsetTimestampDto = z.string().regex(new RegExp("^" + date + "T" + time + "(?:Z|[+-]\\d{2}:?\\d{2})$"))
  .meta({ format: "date-time" });
