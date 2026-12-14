export default {
  expo: {
    platforms: ["ios", "android"], name: "Mermaide Companion", slug: "mermaide-companion", version: "0.0.0", scheme: "mermaide-companion", userInterfaceStyle: "automatic",
    ios: { bundleIdentifier: "org.mermaide.companion", supportsTablet: true },
    android: { package: "org.mermaide.companion", allowBackup: false },
    updates: { enabled: false, checkAutomatically: "NEVER" },
    plugins: [["expo-camera", { cameraPermission: "Scan a private QR from your Mermaide desktop to pair this phone.", microphonePermission: false, recordAudioAndroid: false, barcodeScannerEnabled: true }], "expo-secure-store", "expo-notifications"],
  },
};
