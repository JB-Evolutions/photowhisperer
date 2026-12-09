// White balance the classifier picks for a scene. orchestrate.ts maps it to a
// colour temperature through WB_COLOR_TEMP in constants.ts.
export type WhiteBalance = "daylight" | "cloudy" | "shade" | "tungsten" | "fluorescent" | "flash" | "auto";
