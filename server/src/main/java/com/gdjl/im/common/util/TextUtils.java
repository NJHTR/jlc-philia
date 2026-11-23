package com.gdjl.im.common.util;

public final class TextUtils {

    private TextUtils() { }

    public static String initial(String value) {
        if (value == null || value.isBlank()) {
            return "?";
        }
        int end = value.offsetByCodePoints(0, 1);
        return value.substring(0, end).toUpperCase();
    }

    public static String snippet(String value, int maxLength) {
        if (value == null) {
            return "";
        }
        String compact = value.replaceAll("\\s+", " ").trim();
        return compact.length() <= maxLength ? compact : compact.substring(0, maxLength) + "…";
    }
}