import { expect, it, vi } from "vite-plus/test";

import { checkRajeshUpdate, installRajeshUpdateChecks } from "./rajesh-updates";

const mocks = vi.hoisted(() => ({
  native: {
    installedVersion: vi.fn<() => Promise<number>>(),
    installRelease: vi.fn<(digest: string, version: number) => Promise<string>>(),
    clearDownload: vi.fn<() => Promise<void>>(),
    openInstallSettings: vi.fn<() => Promise<void>>(),
  },
  listen: vi.fn<(event: string, listener: (state: "active" | "background") => void) => void>(),
  alert: vi.fn(),
  confirm: vi.fn<(options: { onConfirm: () => void }) => void>(),
  toast: vi.fn<(message: string, duration: number) => void>(),
}));

vi.mock("expo", () => ({ requireOptionalNativeModule: () => mocks.native }));
vi.mock("expo-application", () => ({ applicationId: "tech.ashank.t3code.chat" }));
vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (event: string, listener: (state: "active" | "background") => void) => {
      mocks.listen(event, listener);
      return { remove() {} };
    },
  },
  Platform: { OS: "android" },
  ToastAndroid: { show: mocks.toast, LONG: 1 },
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert, confirm: mocks.confirm }));

const digest = "a".repeat(64);
const release = {
  draft: false,
  prerelease: false,
  tag_name: "rajesh-chat-v3",
  assets: [
    {
      name: "rajesh-chat-arm64.apk",
      browser_download_url:
        "https://github.com/aShanki/t3code/releases/download/rajesh-chat-v3/rajesh-chat-arm64.apk",
      digest: `sha256:${digest}`,
    },
  ],
};

function setup(response = Response.json(release)) {
  vi.resetAllMocks();
  mocks.native.installedVersion.mockResolvedValue(2);
  mocks.native.installRelease.mockResolvedValue("submitted");
  mocks.native.clearDownload.mockResolvedValue(undefined);
  mocks.native.openInstallSettings.mockResolvedValue(undefined);
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => response.clone());
}

it("hands a newer release candidate to Android without waiting for a tap", async () => {
  using _fetch = setup();

  await checkRajeshUpdate();

  expect(mocks.native.installRelease).toHaveBeenCalledExactlyOnceWith(digest, 3);
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("clears an old download when GitHub no longer has a latest release", async () => {
  using _fetch = setup(new Response(null, { status: 404 }));
  await checkRajeshUpdate(true);

  expect(mocks.native.clearDownload).toHaveBeenCalledOnce();
  expect(mocks.native.installRelease).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledOnce();
});

it("reports GitHub and installer failures from a manual check", async () => {
  using fetch = setup(new Response(null, { status: 503 }));

  await checkRajeshUpdate(true);
  expect(mocks.toast).toHaveBeenLastCalledWith(expect.stringContaining("503"), 1);
  expect(mocks.native.installRelease).not.toHaveBeenCalled();

  fetch.mockResolvedValue(Response.json(release));
  mocks.native.installRelease.mockRejectedValue(new Error("The update's checksum did not match."));
  await checkRajeshUpdate(true);
  expect(mocks.toast).toHaveBeenLastCalledWith(expect.stringContaining("checksum"), 1);
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("rechecks when the user returns from granting install permission", async () => {
  using _fetch = setup();
  const prompt = Promise.withResolvers<() => void>();
  const retried = Promise.withResolvers<void>();
  mocks.confirm.mockImplementation(({ onConfirm }) => prompt.resolve(onConfirm));
  mocks.native.installRelease
    .mockResolvedValueOnce("permission-required")
    .mockImplementationOnce(async () => {
      retried.resolve();
      return "submitted";
    });
  vi.stubGlobal("__DEV__", false);
  const stop = installRajeshUpdateChecks();
  try {
    const openSettings = await prompt.promise;
    expect(mocks.native.openInstallSettings).not.toHaveBeenCalled();
    openSettings();
    expect(mocks.native.openInstallSettings).toHaveBeenCalledOnce();

    const listener = mocks.listen.mock.calls[0]?.[1];
    expect(listener).toBeDefined();
    listener?.("background");
    listener?.("active");
    await retried.promise;
    expect(mocks.native.installRelease).toHaveBeenCalledTimes(2);
    expect(mocks.confirm).toHaveBeenCalledOnce();
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});
