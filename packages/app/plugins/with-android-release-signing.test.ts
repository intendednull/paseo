import { describe, expect, it } from "vitest";

const { configureAndroidReleaseSigning } = require("./with-android-release-signing");

// The signing block expo-template-bare-minimum generates in android/app/build.gradle.
const APP_BUILD_GRADLE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
        }
    }
}`;

describe("with-android-release-signing", () => {
  it("signs release builds from env-provided keystore paths", () => {
    const configured = configureAndroidReleaseSigning(APP_BUILD_GRADLE);
    expect(configured).toContain('System.getenv("PASEO_ANDROID_SIGNING_KEYSTORE")');
    expect(configured).toContain('System.getenv("PASEO_ANDROID_SIGNING_PASSWORD_FILE")');
    expect(configured).toContain("signingConfig signingConfigs.release");
    expect(configured).toContain("debug {\n            signingConfig signingConfigs.debug");
  });

  it("is idempotent", () => {
    const configured = configureAndroidReleaseSigning(APP_BUILD_GRADLE);
    expect(configureAndroidReleaseSigning(configured)).toBe(configured);
  });
});
