import Constants from "expo-constants";
import { Platform } from "react-native";

/** A personally built fork: its own app id, no T3 Firebase push, local agent alerts. */
export const isPersonalFork = Constants.expoConfig?.extra?.personalFork === true;

export const localAgentAlertsAvailable = Platform.OS === "android" && isPersonalFork;
