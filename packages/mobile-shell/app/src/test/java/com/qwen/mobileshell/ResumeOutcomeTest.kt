package com.qwen.mobileshell

import org.junit.Assert.*
import org.junit.Test

class ResumeOutcomeTest {
    private val ended = """{"error":"Session was ended","code":"session_ended"}"""

    @Test fun conflictWithSessionEndedCodeIsEnded() {
        assertTrue(isSessionEndedAnswer(409, ended))
        assertTrue(isSessionEndedAnswer(409, "  $ended\n"))
    }

    @Test fun conflictWithOtherCodeIsNotEnded() {
        assertFalse(isSessionEndedAnswer(409, """{"error":"busy","code":"session_busy"}"""))
        assertFalse(isSessionEndedAnswer(409, """{"error":"Session was ended"}"""))
    }

    @Test fun otherStatusesAreNotEnded() {
        assertFalse(isSessionEndedAnswer(200, ended))
        assertFalse(isSessionEndedAnswer(404, ended))
        assertFalse(isSessionEndedAnswer(500, ended))
    }

    @Test fun nullBlankOrMalformedBodyIsNotEnded() {
        assertFalse(isSessionEndedAnswer(409, null))
        assertFalse(isSessionEndedAnswer(409, ""))
        assertFalse(isSessionEndedAnswer(409, "   "))
        assertFalse(isSessionEndedAnswer(409, "not json"))
        assertFalse(isSessionEndedAnswer(409, """{"code":"session_ended""""))
        assertFalse(isSessionEndedAnswer(409, """["session_ended"]"""))
    }
}
