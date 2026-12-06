package com.qwen.mobileshell

/** Result of an automatic `POST /session/:id/resume` attempt. */
internal enum class ResumeOutcome {
    /** Resume succeeded (2xx); reconnect the stream. */
    RESUMED,

    /** The user ended this session on purpose; stop following it for good. */
    ENDED,

    /** Any other failure; keep today's retry-later behaviour. */
    FAILED,
}

/**
 * #294: a session ended on purpose is not brought back by this automatic resume.
 * The gateway answers 409 `{"error":"Session was ended","code":"session_ended"}` to a
 * resume without `"explicit": true`. Null, blank or malformed bodies are never "ended".
 */
internal fun isSessionEndedAnswer(status: Int, body: String?): Boolean {
    if (status != 409 || body.isNullOrBlank()) return false
    val parsed = try {
        SimpleJson.parseFlatObject(body.trim())
    } catch (_: Exception) {
        null
    } ?: return false
    return parsed["code"] == "session_ended"
}
