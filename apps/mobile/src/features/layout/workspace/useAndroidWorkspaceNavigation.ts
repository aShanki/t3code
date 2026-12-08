import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback } from "react";
import { BackHandler, Keyboard, Platform } from "react-native";
import { returnToAndroidWorkspaceList } from "../../../lib/android-workspace-navigation";

import { useWorkspaceTabControls } from "./WorkspaceTabsContext";

export function useWorkspaceBackNavigation(returnTab?: "chat") {
  const navigation = useNavigation();
  const dispatch = useWorkspaceTabControls()?.dispatch;
  return () => {
    if (Platform.OS === "android") {
      returnToAndroidWorkspaceList(
        navigation,
        returnTab ? () => dispatch?.({ type: "select", tab: returnTab }) : undefined,
      );
    } else if (navigation.canGoBack()) navigation.goBack();
    else navigation.dispatch(StackActions.replace("Home"));
  };
}

export function useAndroidWorkspaceBack(returnTab?: "chat") {
  const goBack = useWorkspaceBackNavigation(returnTab);
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        if (Keyboard.isVisible()) Keyboard.dismiss();
        else goBack();
        return true;
      });
      return () => subscription.remove();
    }, [goBack]),
  );
  return goBack;
}
