import {
  createNavigationContainerRef,
  NavigationContainer,
  type Theme,
  useIsFocused,
} from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackScreenProps,
} from "@react-navigation/native-stack";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Linking, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AndroidRelease } from "../compat";
import { chatComputerTarget } from "../chat/chatComputer";
import { createChatEnvironment } from "../chat/chatEnvironment";
import { configureNativeOutbox, useNativeOutboxFlusher } from "../chat/outboxNative";
import { useCameraRecovery } from "../chat/useCameraRecovery";
import { useLinkGate } from "../security/useLinkGate";
import { storeLinkDraft } from "../chat/linkDraft";
import { clearChatNotifications } from "../notifications/clearChatNotifications";
import { nativeNotify } from "../notifications/nativeNotify";
import { back, parseDeepLink, type NavState, type Route, type TabName } from "../nav/routes";
import { chatStackAnimation, type ChatEntry } from "../nav/chatEntry";
import { openChat, replaceWithChat, warmLinkedChat, type ChatTarget } from "./openChat";
import { settleNativeBack } from "./nativeBack";
import type { SecureScreen } from "../chat/secretGuard";
import { BotFormScreen } from "../bots/BotFormScreen";
import { BotThreadsScreen } from "../bots/BotThreadsScreen";
import { BotNewChatScreen } from "../screens/BotNewChatScreen";
import { BotPicker } from "../screens/BotPicker";
import { GroupConversationScreen } from "../groups/GroupConversationScreen";
import { NewGroupScreen } from "../groups/NewGroupScreen";
import { NewTeamScreen } from "../teams/NewTeamScreen";
import { RemovedBotsScreen } from "../teams/RemovedBotsScreen";
import { TeamScreen } from "../teams/TeamScreen";
import type { NativePersonal } from "../personal/nativePersonalClient";
import type { UpdateSnapshot } from "../updater";
import { BotsScreen } from "./BotsScreen";
import { createInAppBannerFeed, type InAppBannerFeed } from "./inAppBannerFeed";
import { InAppPresence } from "./InAppPresence";
import { BottomBar } from "./BottomBar";
import { InlineSheetHost } from "../sheets/InlineSheetHost";
import { ScreenHeader } from "./ScreenHeader";
import { tokens } from "./tokens";
import { FilesScreen } from "../files/FilesScreen";
import { ChatScreen } from "../screens/ChatScreen";
import { StopList } from "../screens/StopList";
import { ChatsListScreen } from "../screens/ChatsListScreen";
import { ComputerScreen } from "../computer/ComputerScreen";
import { DevicesScreen } from "../settings/DevicesScreen";
import { AddProviderScreen } from "../settings/AddProviderScreen";
import { CatalogProviderScreen } from "../settings/CatalogProviderScreen";
import { ProviderScreen } from "../settings/ProviderScreen";
import { SettingsScreen } from "../settings/SettingsScreen";
import { TopReserveInsets } from "../voice/TopReserveInsets";
import { VoiceCallLayer, type VoiceCallNavigation } from "../voice/VoiceCallLayer";
import { ThisPhoneScreen } from "../settings/ThisPhoneScreen";
import { NotificationsScreen } from "../settings/NotificationsScreen";
import { MemoryScreen } from "../settings/MemoryScreen";
import { PasswordsScreen } from "../settings/PasswordsScreen";
import { ApiKeysScreen } from "../settings/ApiKeysScreen";
import { ConnectionsScreen } from "../settings/ConnectionsScreen";
import { EmailScreen } from "../settings/EmailScreen";
import { ExternalMcpScreen } from "../settings/ExternalMcpScreen";
import { RoutineDetailScreen } from "../tasks/RoutineDetailScreen";
import { RoutineFormScreen } from "../tasks/RoutineFormScreen";
import { TaskDetailScreen } from "../tasks/TaskDetailScreen";
import { TasksScreen } from "../tasks/TasksScreen";
import { EmptyText } from "../tasks/TaskUi";

export interface AppShellProps {
  readonly native: NativePersonal;
  readonly installedVersion: string;
  readonly update: UpdateSnapshot | null;
  readonly latest: AndroidRelease | null;
  readonly onCheckNow: () => void;
  readonly onInstall: () => void;
  readonly onOpenPermission: () => void;
  readonly onSignOut: () => void;
}

export type RootStackParamList = {
  Tabs: { readonly tab?: TabName } | undefined;
  Chat: ChatTarget;
  Chats: { readonly botId: string };
  Bot: { readonly botId: string };
  BotNew: undefined;
  BotNewChat: { readonly botId: string };
  Share: { readonly shareId: string };
  BotEdit: { readonly botId: string };
  Group: { readonly groupId: string };
  GroupNew: undefined;
  Task: { readonly taskId: string };
  Routine: { readonly routineId: string };
  RoutineForm: { readonly routineId?: string };
  Team: undefined;
  TeamNew: undefined;
  TeamRemoved: undefined;
  Settings: undefined;
  SettingsNotifications: undefined;
  Provider: { readonly instanceId: string };
  ProviderAdd: undefined;
  ProviderCatalog: { readonly catalogId: string };
  ThisPhone: undefined;
  SettingsDevices: undefined;
  Memory: undefined;
  /** `startNew` opens the new-login or new-key form at once, never with any of its values. */
  Passwords: { readonly startNew?: boolean } | undefined;
  ApiKeys: { readonly startNew?: boolean } | undefined;
  Connections: undefined;
  ConnectionsEmail: undefined;
  ExternalMcp: undefined;
  Stop: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

interface NavigatesToSecureScreen {
  navigate(name: "Passwords", params: { readonly startNew: boolean }): void;
  navigate(name: "ApiKeys", params: { readonly startNew: boolean }): void;
}

/** "Use secure form" with no form open in the chat: an empty new login or new API key. */
function openSecureScreen(navigator: NavigatesToSecureScreen, screen: SecureScreen): void {
  if (screen === "passwords") navigator.navigate("Passwords", { startNew: true });
  else navigator.navigate("ApiKeys", { startNew: true });
}
const navigationRef = createNavigationContainerRef<RootStackParamList>();

const navigationTheme: Theme = {
  dark: true,
  colors: {
    primary: tokens.primary,
    background: tokens.bg,
    card: tokens.bg,
    text: tokens.text,
    border: tokens.border,
    notification: tokens.needs,
  },
  fonts: {
    regular: { fontFamily: "System", fontWeight: "400" },
    medium: { fontFamily: "System", fontWeight: "500" },
    bold: { fontFamily: "System", fontWeight: "600" },
    heavy: { fontFamily: "System", fontWeight: "700" },
  },
};

type TabsProps = NativeStackScreenProps<RootStackParamList, "Tabs">;

function HeaderScreen({
  title,
  onBack,
  children,
}: {
  readonly title: string;
  readonly onBack: () => void;
  readonly children: React.ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <ScreenHeader title={title} onBack={onBack} />
      <View style={styles.tabContent}>{children}</View>
    </View>
  );
}

function ThisPhoneRoute({
  navigation,
  props,
}: NativeStackScreenProps<RootStackParamList, "ThisPhone"> & { readonly props: AppShellProps }) {
  return (
    <ThisPhoneScreen
      native={props.native}
      installedVersion={props.installedVersion}
      snapshot={props.update}
      latest={props.latest}
      onBack={() => navigation.goBack()}
      onCheckNow={props.onCheckNow}
      onInstall={props.onInstall}
      onOpenPermission={props.onOpenPermission}
      onOpenDevices={() => navigation.navigate("SettingsDevices")}
      onSignOut={props.onSignOut}
    />
  );
}

function toNavigationRoute(route: Route): { name: keyof RootStackParamList; params?: object } {
  switch (route.kind) {
    case "tab":
      return { name: "Tabs", params: { tab: route.tab } };
    case "team":
      return { name: "Team" };
    case "teamNew":
      return { name: "TeamNew" };
    case "teamRemoved":
      return { name: "TeamRemoved" };
    case "chat":
      return {
        name: "Chat",
        params:
          route.requestId === undefined
            ? { botId: route.botId, threadId: route.threadId }
            : { botId: route.botId, threadId: route.threadId, requestId: route.requestId },
      };
    case "bot":
      return { name: "Bot", params: { botId: route.botId } };
    case "botNew":
      return { name: "BotNew" };
    case "botNewChat":
      return { name: "BotNewChat", params: { botId: route.botId } };
    case "share":
      return { name: "Share", params: { shareId: route.shareId } };
    case "botEdit":
      return { name: "BotEdit", params: { botId: route.botId } };
    case "group":
      return { name: "Group", params: { groupId: route.groupId } };
    case "groupNew":
      return { name: "GroupNew" };
    case "task":
      return { name: "Task", params: { taskId: route.taskId } };
    case "routine":
      return { name: "Routine", params: { routineId: route.routineId } };
    case "settings":
      return { name: "Settings" };
    case "settingsNotifications":
      return { name: "SettingsNotifications" };
    case "settingsProvidersAdd":
      return { name: "ProviderAdd" };
    case "settingsProvider":
      return { name: "Provider", params: { instanceId: route.instanceId } };
    case "settingsProviderCatalog":
      return { name: "ProviderCatalog", params: { catalogId: route.catalogId } };
    case "thisPhone":
      return { name: "ThisPhone" };
    case "memory":
      return { name: "Memory" };
    case "passwords":
      return { name: "Passwords" };
    case "apiKeys":
      return { name: "ApiKeys" };
    case "connections":
      return { name: "Connections" };
    case "connectionsEmail":
      return { name: "ConnectionsEmail" };
    case "externalMcp":
      return { name: "ExternalMcp" };
    case "stop":
      return { name: "Stop" };
  }
}

const VOICE_CALL_NAVIGATION: VoiceCallNavigation = {
  openChat: (botId, threadId) => {
    if (navigationRef.isReady()) openChat(navigationRef, { botId, threadId });
  },
  openSettings: () => {
    if (navigationRef.isReady()) navigationRef.navigate("Settings");
  },
  openBot: (botId) => {
    if (navigationRef.isReady()) navigationRef.navigate("BotEdit", { botId });
  },
};

/** Renders nothing: it clears the opened chat's notifications from the shade. */
function ChatRead({ threadId }: { readonly threadId: string }) {
  useEffect(() => {
    clearChatNotifications(threadId, nativeNotify);
  }, [threadId]);
  return null;
}

function ChipEntrySettled({
  via,
  onSettled,
}: {
  readonly via: ChatEntry | undefined;
  readonly onSettled: () => void;
}) {
  useEffect(() => {
    if (via === "chip") onSettled();
  }, [via, onSettled]);
  return null;
}

function Shell({ props }: { readonly props: AppShellProps }) {
  const pendingLink = useRef<NavState | null>(null);
  const [navigatorReady, setNavigatorReady] = useState(false);
  const chat = useMemo(() => createChatEnvironment(props.native), [props.native]);
  const banners = useMemo(createInAppBannerFeed, []);

  useEffect(() => {
    configureNativeOutbox(props.native);
  }, [props.native]);
  useNativeOutboxFlusher(props.native, chat);

  const openRecoveredChat = useCallback((botId: string, threadId: string): boolean => {
    if (!navigationRef.isReady()) return false;
    // A chat whose native Back slide is running is not the current chat any more.
    settleNativeBack();
    const current = navigationRef.getCurrentRoute();
    if (current?.name === "Chat") {
      const params = current.params as { readonly threadId?: string } | undefined;
      if (params?.threadId === threadId) return true;
    }
    openChat(navigationRef, { botId, threadId });
    return true;
  }, []);
  useCameraRecovery({
    native: props.native,
    ready: navigatorReady,
    openChat: openRecoveredChat,
  });

  const applyLink = useCallback(
    (state: NavState) => {
      // A notification reply too long to send there arrives as a draft: put it where the composer reads from.
      for (const route of state.stack) {
        if (route.kind === "chat" && route.draft !== undefined) {
          storeLinkDraft(
            props.native.client.ports.kv,
            props.native.environmentId,
            route.threadId,
            route.draft,
          );
        }
      }
      const routes = state.stack.map(toNavigationRoute);
      settleNativeBack();
      navigationRef.reset({ index: routes.length - 1, routes });
    },
    [props.native],
  );

  const openLink = useCallback(
    (raw: string) => {
      const state = parseDeepLink(raw);
      if (state === null) return;
      warmLinkedChat(state);
      if (!navigationRef.isReady()) {
        pendingLink.current = state;
        return;
      }
      applyLink(state);
    },
    [applyLink],
  );

  // Every link from outside goes through the app lock gate: while locked it is held, not acted on.
  const receiveLink = useLinkGate(openLink);
  useEffect(() => {
    void Linking.getInitialURL().then((url) => {
      if (url !== null) receiveLink(url);
    });
    const subscription = Linking.addEventListener("url", (event) => receiveLink(event.url));
    return () => subscription.remove();
  }, [receiveLink]);

  return (
    <NavigationContainer
      ref={navigationRef}
      theme={navigationTheme}
      onReady={() => {
        setNavigatorReady(true);
        const pending = pendingLink.current;
        if (pending !== null) {
          pendingLink.current = null;
          applyLink(pending);
        }
      }}
    >
      <TopReserveInsets>
        <Stack.Navigator
          screenOptions={{
            headerShown: false,
            animation: "fade",
            contentStyle: { backgroundColor: tokens.bg },
          }}
        >
          <Stack.Screen name="Tabs">
            {(screenProps) => (
              <TabsWithBots
                {...screenProps}
                native={props.native}
                chat={chat}
                banners={banners}
                installedVersion={props.installedVersion}
                update={props.update}
                onOpenInstallPermission={props.onOpenPermission}
              />
            )}
          </Stack.Screen>
          <Stack.Screen
            name="Chat"
            options={({ route }) => ({
              animation: chatStackAnimation(route.params.via),
            })}
          >
            {({ navigation, route }) => (
              <>
                <ChatRead threadId={route.params.threadId} />
                <ChipEntrySettled
                  via={route.params.via}
                  onSettled={() => navigation.setParams({ via: undefined })}
                />
                <ChatScreen
                  native={props.native}
                  chat={chat}
                  botId={route.params.botId}
                  threadId={route.params.threadId}
                  entry={route.params.via}
                  onBack={() => navigation.goBack()}
                  onOpenChat={(botId, threadId) =>
                    replaceWithChat(navigation, { botId, threadId, via: "chip" })
                  }
                  onOpenChats={(botId) => navigation.navigate("Chats", { botId })}
                  onEditBot={(botId) => navigation.navigate("BotEdit", { botId })}
                  onOpenRoutine={(routineId) => navigation.navigate("Routine", { routineId })}
                  onOpenComputer={() => navigation.navigate("Tabs", chatComputerTarget())}
                  onOpenMemory={() => navigation.navigate("Memory")}
                  onOpenSecureScreen={(screen) => openSecureScreen(navigation, screen)}
                />
              </>
            )}
          </Stack.Screen>
          <Stack.Screen name="Chats">
            {({ navigation, route }) => (
              <ChatsListScreen
                native={props.native}
                chat={chat}
                botId={route.params.botId}
                onBack={() => navigation.goBack()}
                onOpenChat={(threadId) =>
                  replaceWithChat(navigation, { botId: route.params.botId, threadId })
                }
                onOpenBotChat={(botId, threadId) =>
                  replaceWithChat(navigation, { botId, threadId })
                }
                onOpenTask={(taskId) => navigation.push("Task", { taskId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Bot">
            {({ navigation, route }) => (
              <BotThreadsScreen
                native={props.native}
                chat={chat}
                botId={route.params.botId}
                onBack={() => navigation.goBack()}
                onOpenChat={(threadId) =>
                  openChat(navigation, { botId: route.params.botId, threadId })
                }
                onEditBot={(botId) => navigation.navigate("BotEdit", { botId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="BotNew">
            {({ navigation }) => (
              <BotFormScreen
                native={props.native}
                target={{ kind: "new" }}
                onBack={() => navigation.goBack()}
                onLeave={() => navigation.goBack()}
                onDeleted={() => navigation.popToTop()}
                onOpenTeam={() => navigation.navigate("Team")}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="BotNewChat">
            {({ navigation, route }) => (
              <BotNewChatScreen
                native={props.native}
                botId={route.params.botId}
                onBack={() => navigation.goBack()}
                onStarted={(botId, threadId) => replaceWithChat(navigation, { botId, threadId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Share">
            {({ navigation, route }) => (
              <BotPicker
                native={props.native}
                shareId={route.params.shareId}
                onClose={() => navigation.goBack()}
                onOpenChat={(botId, threadId) => replaceWithChat(navigation, { botId, threadId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="BotEdit">
            {({ navigation, route }) => (
              <BotFormScreen
                native={props.native}
                target={{ kind: "edit", botId: route.params.botId }}
                onBack={() => navigation.goBack()}
                onLeave={() => navigation.goBack()}
                onDeleted={() => navigation.popToTop()}
                onOpenTeam={() => navigation.navigate("Team")}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Group">
            {({ navigation, route }) => (
              <GroupConversationScreen
                native={props.native}
                chat={chat}
                groupId={route.params.groupId}
                onBack={() => navigation.goBack()}
                onOpenChat={(botId, threadId) => replaceWithChat(navigation, { botId, threadId })}
                onEditBot={(botId) => navigation.navigate("BotEdit", { botId })}
                onOpenSecureScreen={(screen) => openSecureScreen(navigation, screen)}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="GroupNew">
            {({ navigation }) => (
              <NewGroupScreen
                native={props.native}
                onBack={() => navigation.goBack()}
                onCreated={(groupId) => navigation.replace("Group", { groupId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Task">
            {({ navigation, route }) => (
              <TaskDetailScreen
                native={props.native}
                taskId={route.params.taskId}
                onBack={() => navigation.goBack()}
                onOpenTask={(taskId) => navigation.push("Task", { taskId })}
                onOpenChat={(botId, threadId) => openChat(navigation, { botId, threadId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Routine">
            {({ navigation, route }) => (
              <RoutineDetailScreen
                native={props.native}
                routineId={route.params.routineId}
                onBack={() => navigation.goBack()}
                onOpenTask={(taskId) => navigation.push("Task", { taskId })}
                onEdit={() => navigation.push("RoutineForm", { routineId: route.params.routineId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="RoutineForm">
            {({ navigation, route }) => (
              <RoutineFormRoute
                native={props.native}
                routineId={route.params?.routineId}
                onBack={() => navigation.goBack()}
                onSaved={(routineId) => navigation.replace("Routine", { routineId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Team">
            {({ navigation }) => (
              <TeamScreen
                native={props.native}
                onBack={() => navigation.goBack()}
                onNewTeam={() => navigation.navigate("TeamNew")}
                onNewBot={() => navigation.navigate("BotNew")}
                onOpenBot={(botId) => navigation.navigate("Bot", { botId })}
                onOpenTask={(taskId) => navigation.navigate("Task", { taskId })}
                onOpenChat={(botId, threadId) => openChat(navigation, { botId, threadId })}
                onOpenChats={(botId) => navigation.navigate("Chats", { botId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="TeamNew">
            {({ navigation }) => (
              <NewTeamScreen
                native={props.native}
                onBack={() => navigation.goBack()}
                onCreated={() => navigation.replace("Team")}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="TeamRemoved">
            {({ navigation }) => (
              <RemovedBotsScreen native={props.native} onBack={() => navigation.goBack()} />
            )}
          </Stack.Screen>
          <Stack.Screen name="Settings">
            {({ navigation }) => (
              <SettingsScreen
                native={props.native}
                installedVersion={props.installedVersion}
                onBack={() => navigation.goBack()}
                onOpenThisPhone={() => navigation.navigate("ThisPhone")}
                onOpenTeam={() => navigation.navigate("Team")}
                onOpenNewBot={() => navigation.navigate("BotNew")}
                onOpenRemovedBots={() => navigation.navigate("TeamRemoved")}
                onOpenProvider={(instanceId) => navigation.navigate("Provider", { instanceId })}
                onOpenAddProvider={() => navigation.navigate("ProviderAdd")}
                onOpenNotifications={() => navigation.navigate("SettingsNotifications")}
                onOpenMemory={() => navigation.navigate("Memory")}
                onOpenPasswords={() => navigation.navigate("Passwords")}
                onOpenApiKeys={() => navigation.navigate("ApiKeys")}
                onOpenConnections={() => navigation.navigate("Connections")}
                onOpenExternalMcp={() => navigation.navigate("ExternalMcp")}
                onOpenRoutines={() => undefined}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="SettingsNotifications">
            {({ navigation }) => (
              <NotificationsScreen native={props.native} onBack={() => navigation.goBack()} />
            )}
          </Stack.Screen>
          <Stack.Screen name="Provider">
            {({ navigation, route }) => (
              <ProviderScreen
                native={props.native}
                instanceId={route.params.instanceId}
                onBack={() => navigation.goBack()}
                onOpenProvider={(instanceId) => navigation.push("Provider", { instanceId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="ProviderAdd">
            {({ navigation }) => (
              <AddProviderScreen
                native={props.native}
                onBack={() => navigation.goBack()}
                onOpenProvider={(instanceId) => navigation.navigate("Provider", { instanceId })}
                onOpenCatalog={(catalogId) => navigation.navigate("ProviderCatalog", { catalogId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="ProviderCatalog">
            {({ navigation, route }) => (
              <CatalogProviderScreen
                native={props.native}
                catalogId={route.params.catalogId}
                onBack={() => navigation.goBack()}
                onInstalled={(instanceId) => navigation.replace("Provider", { instanceId })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Memory">
            {({ navigation }) => (
              <MemoryScreen native={props.native} onBack={() => navigation.goBack()} />
            )}
          </Stack.Screen>
          <Stack.Screen name="Passwords">
            {({ navigation, route }) => (
              <PasswordsScreen
                native={props.native}
                startNew={route.params?.startNew === true}
                onStartedNew={() => navigation.setParams({ startNew: false })}
                onBack={() => navigation.goBack()}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="ApiKeys">
            {({ navigation, route }) => (
              <ApiKeysScreen
                native={props.native}
                startNew={route.params?.startNew === true}
                onStartedNew={() => navigation.setParams({ startNew: false })}
                onBack={() => navigation.goBack()}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Connections">
            {({ navigation }) => (
              <ConnectionsScreen
                native={props.native}
                onBack={() => navigation.goBack()}
                onOpenEmail={() => navigation.navigate("ConnectionsEmail")}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="ConnectionsEmail">
            {({ navigation }) => (
              <EmailScreen native={props.native} onBack={() => navigation.goBack()} />
            )}
          </Stack.Screen>
          <Stack.Screen name="ExternalMcp">
            {({ navigation }) => (
              <ExternalMcpScreen native={props.native} onBack={() => navigation.goBack()} />
            )}
          </Stack.Screen>
          <Stack.Screen name="ThisPhone">
            {(screenProps) => <ThisPhoneRoute {...screenProps} props={props} />}
          </Stack.Screen>
          <Stack.Screen name="SettingsDevices">
            {({ navigation }) => (
              <DevicesScreen native={props.native} onBack={() => navigation.goBack()} />
            )}
          </Stack.Screen>
          <Stack.Screen name="Stop">
            {({ navigation }) => (
              <HeaderScreen title="Stop" onBack={() => navigation.goBack()}>
                <StopList native={props.native} chat={chat} />
              </HeaderScreen>
            )}
          </Stack.Screen>
        </Stack.Navigator>
      </TopReserveInsets>
      <InAppPresence native={props.native} banners={banners} />
      <VoiceCallLayer navigation={VOICE_CALL_NAVIGATION} />
    </NavigationContainer>
  );
}

function RoutineFormRoute({
  native,
  routineId,
  onBack,
  onSaved,
}: {
  readonly native: NativePersonal;
  readonly routineId: string | undefined;
  readonly onBack: () => void;
  readonly onSaved: (routineId: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const routines = native.automation.usePersonalRoutines(native.environmentId);
  if (routineId !== undefined && routines.data === null) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Routine" onBack={onBack} />
        <EmptyText>Loading…</EmptyText>
      </View>
    );
  }
  const routine =
    routineId === undefined
      ? null
      : (routines.data?.routines.find((entry) => entry.routineId === routineId) ?? null);
  if (routineId !== undefined && routine === null) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Routine" onBack={onBack} />
        <EmptyText>This routine was not found.</EmptyText>
      </View>
    );
  }
  return <RoutineFormScreen native={native} routine={routine} onBack={onBack} onSaved={onSaved} />;
}

function TabsWithBots({
  native,
  chat,
  banners,
  installedVersion,
  update,
  onOpenInstallPermission,
  ...screenProps
}: TabsProps & {
  readonly native: NativePersonal;
  readonly chat: ReturnType<typeof createChatEnvironment>;
  readonly banners: InAppBannerFeed;
  readonly installedVersion: string;
  readonly update: UpdateSnapshot | null;
  readonly onOpenInstallPermission: () => void;
}) {
  const insets = useSafeAreaInsets();
  const tab = screenProps.route.params?.tab ?? "bots";
  const { navigation } = screenProps;
  const focused = useIsFocused();

  useEffect(() => {
    if (!focused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (tab === "bots") return false;
      navigation.setParams({ tab: "bots" });
      return true;
    });
    return () => subscription.remove();
  }, [focused, navigation, tab]);

  return (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <InlineSheetHost>
        <View style={styles.tabContent}>
          {tab === "bots" ? (
            <BotsScreen
              native={native}
              chat={chat}
              banners={banners}
              installedVersion={installedVersion}
              update={update}
              onOpenInstallPermission={onOpenInstallPermission}
              onOpenChat={(botId, threadId) => openChat(navigation, { botId, threadId })}
              onOpenChats={(botId) => navigation.navigate("Chats", { botId })}
              onOpenGroup={(groupId) => navigation.navigate("Group", { groupId })}
              onOpenTeam={() => navigation.navigate("Team")}
              onOpenSettings={() => navigation.navigate("Settings")}
            />
          ) : tab === "tasks" ? (
            <TasksScreen
              native={native}
              onOpenTask={(taskId) => navigation.push("Task", { taskId })}
              onOpenChat={(botId, threadId) => openChat(navigation, { botId, threadId })}
              onOpenRoutine={(routineId) => navigation.push("Routine", { routineId })}
              onNewRoutine={() => navigation.navigate("RoutineForm", {})}
            />
          ) : tab === "computer" ? (
            <ComputerScreen
              native={native}
              onOpenChat={(botId, threadId) => openChat(navigation, { botId, threadId })}
            />
          ) : (
            <FilesScreen native={native} />
          )}
        </View>
        <BottomBar
          active={tab}
          bottomInset={insets.bottom}
          onSelect={(next) => navigation.setParams({ tab: next })}
        />
      </InlineSheetHost>
    </View>
  );
}

export function AppShell(props: AppShellProps) {
  return <Shell props={props} />;
}

// The pure stack helpers stay exported for the tests and for later screens.
export { back };

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: tokens.bg },
  tabContent: { flex: 1 },
  placeholder: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 8 },
  placeholderTitle: { color: tokens.text, fontSize: 18, fontWeight: "600" },
  placeholderBody: { color: tokens.textSecondary, fontSize: 13, textAlign: "center" },
  settingsBody: { padding: 16 },
  group: {
    backgroundColor: tokens.surface,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    overflow: "hidden",
  },
  settingsRow: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
  },
  settingsIcon: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: tokens.fillMuted,
  },
  settingsTitle: { color: tokens.text, fontSize: 16, fontWeight: "500" },
  settingsText: { flex: 1, gap: 2 },
  settingsDetail: { color: tokens.textSecondary, fontSize: 12, lineHeight: 16 },
  settingsBadge: {
    minWidth: 24,
    height: 24,
    paddingHorizontal: 7,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: tokens.fillMuted,
  },
  settingsBadgeText: { color: tokens.text, fontSize: 12, fontWeight: "600" },
});
