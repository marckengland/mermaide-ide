import { fetch as expoFetch } from "expo/fetch";
import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { CompanionPushRegistration, PhoneClient } from "@mermaide/companion";
import { createPhoneStore } from "./store.ts";
import { CompanionModel } from "./model.ts";

export function createNativeModel(): CompanionModel {
  let model: CompanionModel | undefined;
  const client = new PhoneClient({ store: createPhoneStore(SecureStore), random: Crypto.getRandomBytes, fetch: expoFetch, name: Platform.OS === "ios" ? "iPhone" : "Android phone", changed: state => model?.link(state), event: event => model?.event(event) });
  model = new CompanionModel(client); return model;
}
export async function nativePushRegistration() {
  const permission = await Notifications.requestPermissionsAsync();
  if (!permission.granted) throw new Error("Push permission unavailable.");
  const device = await Notifications.getDevicePushTokenAsync();
  if (typeof device.data !== "string") throw new Error("Push registration unavailable.");
  return CompanionPushRegistration.parse({ platform: Platform.OS === "ios" ? "apns" : "fcm", token: Platform.OS === "ios" ? device.data.toLowerCase() : device.data });
}
export function watchNotifications(refresh: (routeId: unknown) => void): () => void {
  const received = Notifications.addNotificationReceivedListener(notification => refresh(notification.request.content.data?.routeId));
  const opened = Notifications.addNotificationResponseReceivedListener(response => refresh(response.notification.request.content.data?.routeId));
  return () => { received.remove(); opened.remove(); };
}
