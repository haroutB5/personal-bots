import {
  PROVIDER_ACCOUNT_NAME_MAX,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { commandFailureMessage } from "@hbots/personal-client/bots/commandFeedback";
import {
  accountRemovalBlockedText,
  botsBlockingAccountRemoval,
  isRemovableProviderAccount,
  providerAccountNameProblem,
  providerAccountRows,
  type ProviderAccountRow,
} from "@hbots/personal-client/settings/providerAccounts";
import { checkPastedAddress, landingOf } from "@hbots/personal-client/settings/signInAddress";
import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import type { NativePersonal } from "../personal/nativePersonalClient";
import { SheetShell } from "../sheets/SheetShell";
import { SheetText } from "../sheets/SheetText";
import { tokens } from "../shell/tokens";
import { ProviderConfirmSheet } from "./ProviderSheets";
import { Field, Notice, PrimaryButton, Row, Section, SectionNote, TextButton } from "./SettingsUi";
import { useTimeZone } from "../time/useTimeZone";

/**
 * Settings > Antigravity > Accounts (1.67.92). Each Google account is its own
 * provider instance: its own profile folder, sign-in, usage and limits. Bots pick
 * an account by name in the bot form; nothing moves a bot between accounts.
 */
export function ProviderAccountsSection({
  native,
  snapshot,
  hasSavedConfig,
  onOpenAccount,
  onRemoved,
}: {
  readonly native: NativePersonal;
  readonly snapshot: ServerProvider;
  /** Rename writes the saved instance; an instance with no saved settings has none yet. */
  readonly hasSavedConfig: boolean;
  readonly onOpenAccount: (instanceId: string) => void;
  readonly onRemoved: () => void;
}) {
  const environmentId = native.environmentId as EnvironmentId;
  const providers = native.useProviders();
  const bots = native.bots.usePersonalBotsList(environmentId);
  const addAccount = native.client.useAtomCommand(native.providers.addProviderAccount, {
    reportFailure: false,
  });
  const renameAccount = native.client.useAtomCommand(native.providers.renameProviderAccount, {
    reportFailure: false,
  });
  const removeAccount = native.client.useAtomCommand(native.providers.removeProviderAccount, {
    reportFailure: false,
  });
  const [nameSheet, setNameSheet] = useState<"add" | "rename" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [renderNow] = useState(() => Date.now());
  useTimeZone();

  const rows = providerAccountRows(providers, snapshot.driver, renderNow);
  const current = rows.find((row) => row.instanceId === snapshot.instanceId) ?? null;
  const first = current?.first ?? true;
  const removable = !first && isRemovableProviderAccount(snapshot.instanceId, snapshot.driver);

  const askRemove = () => {
    setError(null);
    setNotice(null);
    const users = botsBlockingAccountRemoval(snapshot.instanceId, bots.data?.bots ?? []);
    if (users.length > 0) {
      setError(accountRemovalBlockedText(current?.label ?? snapshot.instanceId, users));
      return;
    }
    setConfirmRemove(true);
  };

  const remove = async () => {
    setRemoving(true);
    const result = await removeAccount({
      environmentId,
      input: { instanceId: snapshot.instanceId as ProviderInstanceId },
    });
    setRemoving(false);
    const failure =
      result === null
        ? "Not connected to your computer."
        : commandFailureMessage(result, "Couldn't remove the account.");
    setConfirmRemove(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    onRemoved();
  };

  return (
    <>
      <Section label="Accounts">
        {rows.map((row) => (
          <AccountRow
            key={row.instanceId}
            row={row}
            current={row.instanceId === snapshot.instanceId}
            onOpen={() => onOpenAccount(row.instanceId)}
          />
        ))}
        <Row
          title="Add account"
          hint="Another Google account, with its own sign-in and limits"
          onPress={() => {
            setError(null);
            setNotice(null);
            setNameSheet("add");
          }}
          accessibilityLabel="Add account"
        />
        {hasSavedConfig ? (
          <Row
            title="Rename this account"
            hint={`Shown as ${current?.label ?? snapshot.instanceId} in the bot form`}
            onPress={() => {
              setError(null);
              setNotice(null);
              setNameSheet("rename");
            }}
            accessibilityLabel="Rename this account"
            last={!removable}
          />
        ) : null}
        {!removable ? null : (
          <Row
            title="Remove this account"
            hint="Signs it out and deletes its sign-in from your computer. The first account stays."
            onPress={askRemove}
            accessibilityLabel="Remove this account"
            last
          />
        )}
        {notice === null ? null : <Notice tone="success">{notice}</Notice>}
        {error === null ? null : <Notice tone="danger">{error}</Notice>}
        {rows.length > 1 ? (
          <SectionNote>
            Each account has its own Google sign-in and limits. Pick the account in each bot's
            settings; bots never switch accounts by themselves.
          </SectionNote>
        ) : null}
      </Section>
      <AccountNameSheet
        visible={nameSheet !== null}
        title={nameSheet === "rename" ? "Rename account" : "Add account"}
        initial={nameSheet === "rename" ? (current?.label ?? "") : ""}
        rows={rows}
        ownInstanceId={nameSheet === "rename" ? snapshot.instanceId : null}
        saveLabel={nameSheet === "rename" ? "Save" : "Add"}
        onClose={() => setNameSheet(null)}
        onSave={async (displayName) => {
          if (nameSheet === "rename") {
            const result = await renameAccount({
              environmentId,
              input: { instanceId: snapshot.instanceId as ProviderInstanceId, displayName },
            });
            const failure =
              result === null
                ? "Not connected to your computer."
                : commandFailureMessage(result, "Couldn't rename the account.");
            if (failure === null) setNotice(`Renamed to ${displayName}.`);
            return failure;
          }
          const result = await addAccount({
            environmentId,
            input: { driver: "antigravity", displayName },
          });
          if (result === null) return "Not connected to your computer.";
          const failure = commandFailureMessage(result, "Couldn't add the account.");
          if (failure !== null) return failure;
          if (result._tag === "Success") onOpenAccount(result.value.instanceId);
          return null;
        }}
      />
      <ProviderConfirmSheet
        visible={confirmRemove}
        title={`Remove ${current?.label ?? "this account"}?`}
        subtitle="From your computer"
        body="Its Google sign-in and saved data on your computer are deleted. Chat history is kept. Your other accounts are not touched."
        confirmLabel="Remove"
        busy={removing}
        onClose={() => setConfirmRemove(false)}
        onConfirm={() => void remove()}
      />
    </>
  );
}

function AccountRow({
  row,
  current,
  onOpen,
}: {
  readonly row: ProviderAccountRow;
  readonly current: boolean;
  readonly onOpen: () => void;
}) {
  const hint = row.usage === null ? row.status : `${row.status}\n${row.usage}`;
  return (
    <Row
      title={row.label}
      hint={hint}
      value={current ? "This account" : undefined}
      onPress={current ? undefined : onOpen}
      accessibilityLabel={`${row.label}, ${row.status}${current ? ", this account" : ""}`}
    />
  );
}

/** Name an account: add a new one, or rename this one. */
function AccountNameSheet({
  visible,
  title,
  initial,
  rows,
  ownInstanceId,
  saveLabel,
  onClose,
  onSave,
}: {
  readonly visible: boolean;
  readonly title: string;
  readonly initial: string;
  readonly rows: ReadonlyArray<ProviderAccountRow>;
  readonly ownInstanceId: string | null;
  readonly saveLabel: string;
  readonly onClose: () => void;
  /** Resolves to the failure to show, or null when saved. */
  readonly onSave: (displayName: string) => Promise<string | null>;
}) {
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    /* eslint-disable react/set-state-in-effect -- opening the sheet refills the field */
    if (visible) {
      setDraft(initial);
      setError(null);
    }
    /* eslint-enable react/set-state-in-effect */
  }, [visible, initial]);

  const problem = providerAccountNameProblem(draft, rows, ownInstanceId);
  const unchanged = ownInstanceId !== null && draft.trim() === initial.trim();
  const canSave = !saving && draft.trim().length > 0;

  const save = async () => {
    if (!canSave) return;
    if (unchanged) {
      onClose();
      return;
    }
    if (problem !== null) {
      setError(problem);
      return;
    }
    setSaving(true);
    const failure = await onSave(draft.trim());
    setSaving(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    onClose();
  };

  return (
    <SheetShell visible={visible} title={title} onClose={onClose} inline>
      <View style={styles.sheetBody}>
        <SheetText
          value={draft}
          onChangeText={(next) => {
            setDraft(next);
            setError(null);
          }}
        >
          {(text, onChangeText) => (
            <TextInput
              value={text}
              onChangeText={onChangeText}
              placeholder="Gemini – work"
              placeholderTextColor={tokens.textTertiary}
              accessibilityLabel="Account name"
              autoFocus
              maxLength={PROVIDER_ACCOUNT_NAME_MAX}
              returnKeyType="done"
              onSubmitEditing={() => void save()}
              style={styles.input}
            />
          )}
        </SheetText>
        <Pressable
          onPress={() => void save()}
          disabled={!canSave}
          accessibilityRole="button"
          accessibilityLabel={saveLabel}
          accessibilityState={{ disabled: !canSave }}
          style={({ pressed }) => [
            styles.save,
            pressed ? styles.pressed : null,
            !canSave ? styles.disabled : null,
          ]}
        >
          <Text style={styles.saveLabel} maxFontSizeMultiplier={1.3}>
            {saving ? "Saving…" : saveLabel}
          </Text>
        </Pressable>
        {error === null ? null : <Notice tone="danger">{error}</Notice>}
        <Text style={styles.note} maxFontSizeMultiplier={1.4}>
          {ownInstanceId === null
            ? "Then sign in to the Google account you want on the new account's page."
            : "Bots show this name when you pick a model."}
        </Text>
      </View>
    </SheetShell>
  );
}

/**
 * Finishing a Google sign-in from the phone. Google lands either on the laptop's
 * own address (http://127.0.0.1:…), which a phone can't open, or on a page that
 * shows a code (Antigravity); the owner pastes that address or code here.
 */
export function ProviderSignInCard({
  native,
  instanceId,
  label,
}: {
  readonly native: NativePersonal;
  readonly instanceId: string;
  readonly label: string;
}) {
  const environmentId = native.environmentId as EnvironmentId;
  const auth = native.providers.useProviderAuthState(
    environmentId,
    instanceId as ProviderInstanceId,
  );
  const complete = native.client.useAtomCommand(native.providers.completeProviderAuth, {
    reportFailure: false,
  });
  const cancel = native.client.useAtomCommand(native.providers.cancelProviderAuth, {
    reportFailure: false,
  });
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const state = auth.data ?? null;
  if (state === null) return null;
  if (state.phase === "verifying") {
    return (
      <Section label="Google sign-in">
        <Row title="Checking your sign-in…" hint={`For ${label}`} last />
      </Section>
    );
  }
  if (state.phase === "failed" && state.message !== null) {
    return (
      <Section label="Google sign-in">
        <Notice tone="danger">{state.message}</Notice>
      </Section>
    );
  }
  if (state.phase !== "waiting" || state.authorizationUrl === null || state.flowId === null) {
    return null;
  }
  const flowId = state.flowId;
  const authorizationUrl = state.authorizationUrl;
  const landsOnPage = landingOf(authorizationUrl)?.kind === "page";

  const finish = async () => {
    const check = checkPastedAddress(pasted, authorizationUrl);
    if (!check.ok) {
      setError(check.message.replaceAll("Safari", "the browser"));
      return;
    }
    setBusy(true);
    setError(null);
    const result = await complete({
      environmentId,
      input: { instanceId: instanceId as ProviderInstanceId, flowId, callbackUrl: check.address },
    });
    setBusy(false);
    const failure =
      result === null
        ? "Not connected to your computer."
        : commandFailureMessage(result, "That address didn't work. Start sign-in again.");
    if (failure !== null) setError(failure);
    else setPasted("");
  };

  return (
    <Section label="Google sign-in">
      <SectionNote>
        {landsOnPage
          ? `1. Open the sign-in page and choose the Google account for ${label}.\n2. Copy the code the next page shows (or the whole address from its address bar).\n3. Paste it here and tap Finish.`
          : `1. Open the sign-in page and choose the Google account for ${label}.\n2. When the browser says the page can't be reached, copy the whole address from its address bar.\n3. Paste it here and tap Finish.`}
      </SectionNote>
      <View style={styles.signInButtons}>
        <PrimaryButton
          label="Open sign-in page"
          onPress={() => void Linking.openURL(authorizationUrl)}
        />
        <TextButton
          label={copied ? "Link copied" : "Copy link"}
          onPress={() => {
            void Clipboard.setStringAsync(authorizationUrl).then(() => setCopied(true));
          }}
        />
      </View>
      <Field
        label={landsOnPage ? "Code or address after sign-in" : "Address after sign-in"}
        value={pasted}
        onChangeText={(next) => {
          setPasted(next);
          setError(null);
        }}
        placeholder={landsOnPage ? "4/0A… or https://…" : "http://127.0.0.1:…"}
        keyboardType={landsOnPage ? "default" : "url"}
        autoCapitalize="none"
        autoComplete="off"
        error={error}
      />
      <View style={styles.signInButtons}>
        <TextButton
          label="Cancel"
          disabled={busy}
          onPress={() => {
            setPasted("");
            setError(null);
            void cancel({
              environmentId,
              input: { instanceId: instanceId as ProviderInstanceId, flowId },
            });
          }}
        />
        <PrimaryButton
          label={busy ? "Finishing…" : "Finish"}
          onPress={() => void finish()}
          busy={busy}
          disabled={pasted.trim().length === 0}
        />
      </View>
    </Section>
  );
}

const styles = StyleSheet.create({
  sheetBody: { paddingHorizontal: 16, paddingBottom: 16, gap: 10 },
  input: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.bg,
    color: tokens.text,
    fontSize: 16,
    paddingHorizontal: 12,
  },
  save: {
    minHeight: 44,
    borderRadius: 10,
    backgroundColor: tokens.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  saveLabel: { color: tokens.primaryText, fontSize: 15, fontWeight: "600" },
  note: { color: tokens.textSecondary, fontSize: 13, lineHeight: 18 },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.5 },
  signInButtons: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
});
