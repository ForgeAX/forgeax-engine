plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.forgeax.nativehost"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.forgeax.game"
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    // Enforce Android 15+ 16 KB uncompressed ELF page alignment (extractNativeLibs=false).
    packaging {
        jniLibs {
            useLegacyPackaging = false
        }
    }

    // Keep game assets uncompressed for zero-unpack AAssetManager_open / fd seek reads.
    androidResources {
        noCompress += listOf("mjs", "js", "json", "glb", "ktx2", "mp4", "ogg", "ttf", "otf", "wasm", "bin")
    }
}

dependencies {
    // Engine native runtime (.aar) drops in here; engine upgrades never touch game Activity code.
    implementation(fileTree(mapOf("dir" to "libs", "include" to listOf("*.aar", "*.jar"))))

    // Commercial SDKs (Google Play Billing, Login, Ads, Crashlytics, etc.) add standard Maven coords here:
    // implementation("com.android.billingclient:billing-ktx:7.1.1")
}
