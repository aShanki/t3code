import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { needsDeviceSetup } from "../components/chat/useRightPanelActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { deviceEnvironment, readLoadedDeviceState } from "./device";

describe("device state demand gating", () => {
  it("reads null without mounting device.subscribeState when unloaded", () => {
    const environmentId = EnvironmentId.make("env-device-unloaded-test");
    const atom = deviceEnvironment.state({ environmentId, input: {} });

    expect(appAtomRegistry.getNodes().has(atom)).toBe(false);
    expect(readLoadedDeviceState(environmentId)).toBeNull();
    expect(appAtomRegistry.getNodes().has(atom)).toBe(false);
  });

  it("derives setup requirement from server settings when unloaded and prefers loaded state", () => {
    expect(needsDeviceSetup(null, null)).toBe(true);
    expect(
      needsDeviceSetup(null, {
        enableDeviceSupport: false,
        deviceOnboardingCompleted: true,
        flarialFleetDeviceHosts: [],
      }),
    ).toBe(true);
    expect(
      needsDeviceSetup(null, {
        enableDeviceSupport: true,
        deviceOnboardingCompleted: false,
        flarialFleetDeviceHosts: [],
      }),
    ).toBe(true);
    expect(
      needsDeviceSetup(null, {
        enableDeviceSupport: true,
        deviceOnboardingCompleted: true,
        flarialFleetDeviceHosts: [],
      }),
    ).toBe(false);
    expect(
      needsDeviceSetup(
        { onboardingCompleted: true, hostStatus: "disabled", hosts: [] },
        { enableDeviceSupport: true, deviceOnboardingCompleted: true, flarialFleetDeviceHosts: [] },
      ),
    ).toBe(true);
    expect(
      needsDeviceSetup(
        { onboardingCompleted: true, hostStatus: "ready", hosts: [] },
        {
          enableDeviceSupport: false,
          deviceOnboardingCompleted: false,
          flarialFleetDeviceHosts: [],
        },
      ),
    ).toBe(false);
    expect(
      needsDeviceSetup(null, {
        enableDeviceSupport: false,
        deviceOnboardingCompleted: false,
        flarialFleetDeviceHosts: [
          {
            kind: "flarial-fleet",
            id: "fleet",
            label: "Flarial Fleet",
            brokerUrl: "http://100.77.1.92:8764",
            token: "",
          },
        ],
      }),
    ).toBe(false);
  });
});
