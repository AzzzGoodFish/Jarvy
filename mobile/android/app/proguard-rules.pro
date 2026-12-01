-keepattributes *Annotation*
-keep class com.goodfish.jarvy.MainActivity$JarvyMobileJs {
    @android.webkit.JavascriptInterface <methods>;
}
-dontwarn okio.**
-dontwarn okhttp3.**
