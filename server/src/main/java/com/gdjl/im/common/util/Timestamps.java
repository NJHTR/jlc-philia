package com.gdjl.im.common.util;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalDateTime;

public final class Timestamps {

    private Timestamps() { }

    public static LocalDateTime now(Clock clock) {
        return LocalDateTime.ofInstant(clock.instant(), clock.getZone());
    }

    public static Instant toInstant(LocalDateTime value, Clock clock) {
        return value == null ? null : value.atZone(clock.getZone()).toInstant();
    }
}