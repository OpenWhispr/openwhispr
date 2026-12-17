function calendarOAuthAvailability(env = process.env) {
  return {
    google: Boolean(env.GOOGLE_CALENDAR_CLIENT_ID && env.GOOGLE_CALENDAR_CLIENT_SECRET),
    microsoft: Boolean(env.MICROSOFT_CALENDAR_CLIENT_ID),
  };
}

module.exports = { calendarOAuthAvailability };
