import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FlarialFleetDeviceHostConfig } from "@t3tools/contracts/device";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { deviceEnvironment } from "../../state/device";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const isFleetHost = Schema.is(FlarialFleetDeviceHostConfig);

export function FlarialFleetDeviceHostEditor(props: {
  host: FlarialFleetDeviceHostConfig;
  environmentId: EnvironmentId;
  isNew: boolean;
  busy: boolean;
  onSave: (host: FlarialFleetDeviceHostConfig) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.host);
  const [tokenValid, setTokenValid] = useState(true);
  const [check, setCheck] = useState<{ pending: boolean; error?: string } | null>(null);
  const tokenId = useId();
  const sources = useSecretSources(props.environmentId);
  const canCheck = useAtomValue(
    deviceEnvironment.fleetConnection.permissionAtom(props.environmentId),
  );
  const runCheck = useAtomCommand(deviceEnvironment.fleetConnection, { reportFailure: false });
  const savedToken =
    typeof draft.token === "string" && draft.token !== "" && draft.token === props.host.token;
  const next = { ...draft, label: draft.label.trim(), brokerUrl: draft.brokerUrl.trim() };
  const valid = tokenValid && isFleetHost(next);
  const disabled = props.busy || check?.pending === true;
  const edit = (patch: Partial<FlarialFleetDeviceHostConfig>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setCheck(null);
  };

  const checkConnection = async () => {
    setCheck({ pending: true });
    const result = await runCheck({
      environmentId: props.environmentId,
      input: {
        brokerUrl: next.brokerUrl,
        ...(!props.isNew && draft.token === props.host.token ? { hostId: draft.id } : {}),
        ...(savedToken ? {} : { token: draft.token }),
      },
    });
    setCheck(
      result._tag === "Success"
        ? { pending: false }
        : { pending: false, error: String(Cause.squash(result.cause)) },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onClose();
      }}
    >
      <DialogPopup showCloseButton={!props.busy}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !disabled) props.onSave(next);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {props.isNew ? gt`Add Flarial Fleet source` : gt`Edit Flarial Fleet source`}
            </DialogTitle>
            <DialogDescription>
              <T>Watch Minecraft leases from a Flarial Fleet broker.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4 text-sm">
              <label className="block space-y-1.5">
                <span>
                  <T>Label</T>
                </span>
                <Input
                  value={draft.label}
                  onChange={(event) => edit({ label: event.target.value })}
                  disabled={disabled}
                />
              </label>
              <label className="block space-y-1.5">
                <span>
                  <T>Broker URL</T>
                </span>
                <Input
                  type="url"
                  value={draft.brokerUrl}
                  onChange={(event) => edit({ brokerUrl: event.target.value })}
                  disabled={disabled}
                />
              </label>
              <div className="space-y-1.5">
                <label htmlFor={tokenId}>
                  <T>Observer token</T>
                </label>
                <div className="flex items-center gap-2">
                  <SecretSourceInput
                    id={tokenId}
                    aria-label={gt`Observer token`}
                    className="min-w-0 flex-1"
                    configured={savedToken}
                    value={savedToken ? "" : draft.token}
                    sources={sources}
                    environmentId={props.environmentId}
                    onValidityChange={setTokenValid}
                    onSecretChange={(value) => edit({ token: value ?? "" })}
                    onChange={(event) => edit({ token: event.target.value })}
                    disabled={disabled}
                  />
                  {draft.token ? (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => edit({ token: "" })}
                      disabled={disabled}
                    >
                      <T>Clear</T>
                    </Button>
                  ) : null}
                </div>
                <p className="text-muted-foreground">
                  <T>
                    Leave blank to use the environment server's token file for the default broker.
                  </T>
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void checkConnection()}
                  disabled={!canCheck || !valid || disabled}
                >
                  <T>Test connection</T>
                </Button>
                <div role="status">
                  {check?.pending ? (
                    <T>Checking connection…</T>
                  ) : check?.error ? (
                    <span className="text-destructive">{check.error}</span>
                  ) : check ? (
                    <T>Connected to Flarial Fleet</T>
                  ) : null}
                </div>
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={props.onClose} disabled={props.busy}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!valid || disabled || !canCheck}>
              <T>Save host</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
