#!/bin/bash
# Adds the on-device Python engine (yt-dlp + the Python app's backend) to the Android project.
# Run from the repository root after "npx cap sync android".
set -euo pipefail
APP=android/app
PKG=$APP/src/main/java/com/ahmadac/weblauncher

echo "== Engine sources and packages"
mkdir -p $APP/src/main/python $APP/src/main/assets $PKG
cp plugins/python-ios/app/*.py $APP/src/main/python/
rm -rf /tmp/seed
VS_PLATFORM=android python3 plugins/python-ios/app/vs_pkgs.py seed /tmp/seed
test -d "$(ls -d /tmp/seed/yt-dlp-* | head -1)/yt_dlp"
(cd /tmp/seed && zip -qr - .) > $APP/src/main/assets/seed.zip

echo "== QuickJS (yt-dlp needs a JavaScript runtime for YouTube)"
NDK=${ANDROID_NDK_LATEST_HOME:-$ANDROID_NDK_HOME}
rm -rf /tmp/qjs
git clone -q --depth 1 --branch v0.19.0 https://github.com/quickjs-ng/quickjs.git /tmp/qjs
cmake -S /tmp/qjs -B /tmp/qjs/build -DCMAKE_TOOLCHAIN_FILE=$NDK/build/cmake/android.toolchain.cmake \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-24 -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
  -DCMAKE_EXE_LINKER_FLAGS=-Wl,-z,max-page-size=16384
cmake --build /tmp/qjs/build --target qjs_exe -j4
# Android only lets an app run programs that were installed as native libraries
mkdir -p $APP/src/main/jniLibs/arm64-v8a
cp /tmp/qjs/build/qjs $APP/src/main/jniLibs/arm64-v8a/libqjs.so

echo "== Gradle (Chaquopy)"
cp plugins/android/PythonHostPlugin.java plugins/android/InstagramPlugin.java $PKG/
sed -i "s/minSdkVersion = .*/minSdkVersion = 24/" android/variables.gradle
sed -i "/classpath 'com.android.tools.build:gradle/a\\        classpath 'com.chaquo.python:gradle:17.0.0'" android/build.gradle
grep -q chaquo android/build.gradle
sed -i "/apply plugin: 'com.android.application'/a apply plugin: 'com.chaquo.python'" $APP/build.gradle
grep -q chaquo $APP/build.gradle
cat >> $APP/build.gradle <<'GRADLE'

android {
    defaultConfig { ndk { abiFilters "arm64-v8a" } }
    packagingOptions { jniLibs { useLegacyPackaging = true } }
}

chaquopy {
    defaultConfig {
        version = "3.13"
        buildPython "python3.13"
    }
}
GRADLE

echo "== Registering the plugin"
sed -i 's/super.onCreate(savedInstanceState);/registerPlugin(PythonHostPlugin.class);\n    registerPlugin(InstagramPlugin.class);\n    super.onCreate(savedInstanceState);/' $PKG/MainActivity.java
grep -q PythonHostPlugin $PKG/MainActivity.java
