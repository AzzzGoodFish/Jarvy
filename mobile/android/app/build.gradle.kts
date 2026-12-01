plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val rootPkgFile = file("../../../package.json")
val jarvyVersion: String = if (rootPkgFile.exists()) {
    Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(rootPkgFile.readText())?.groupValues?.get(1) ?: "0.1.0"
} else {
    "0.1.0"
}
val verParts = jarvyVersion.split(".").mapNotNull { it.takeWhile(Char::isDigit).toIntOrNull() }
val computedVersionCode = maxOf(
    1,
    verParts.getOrElse(0) { 0 } * 10000 + verParts.getOrElse(1) { 0 } * 100 + verParts.getOrElse(2) { 1 },
)

android {
    namespace = "com.goodfish.jarvy"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.goodfish.jarvy"
        minSdk = 26
        targetSdk = 35
        versionCode = computedVersionCode
        versionName = jarvyVersion
    }

    signingConfigs {
        val storePath = System.getenv("JARVY_ANDROID_KEYSTORE")
        if (!storePath.isNullOrBlank() && file(storePath).exists()) {
            create("release") {
                storeFile = file(storePath)
                storePassword = System.getenv("JARVY_ANDROID_KEYSTORE_PASSWORD") ?: ""
                keyAlias = System.getenv("JARVY_ANDROID_KEY_ALIAS") ?: "jarvy"
                keyPassword = System.getenv("JARVY_ANDROID_KEY_PASSWORD") ?: ""
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // Networking: pinned TLS, HTTP/SSE, and terminal WebSocket relay
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // Zero-GMS offline QR scanner (CameraX + pure-Java ZXing)
    val cameraxVersion = "1.4.1"
    implementation("androidx.camera:camera-core:$cameraxVersion")
    implementation("androidx.camera:camera-camera2:$cameraxVersion")
    implementation("androidx.camera:camera-lifecycle:$cameraxVersion")
    implementation("androidx.camera:camera-view:$cameraxVersion")
    implementation("com.google.zxing:core:3.5.3")
}
