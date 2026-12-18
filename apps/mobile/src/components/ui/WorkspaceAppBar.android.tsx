import { useGT } from "gt-react-native";
import { Box, Icon, RNHostView } from "@expo/ui/jetpack-compose";
import { size } from "@expo/ui/jetpack-compose/modifiers";
import type { MenuAction } from "@react-native-menu/menu";
import {
  createContext,
  use,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Pressable, View } from "react-native";

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { AndroidHeaderIconButton } from "./AndroidScreenHeader.android";
import type { AppSymbolName } from "./AppSymbol";
import { AppText } from "./AppText";
import { NativeAppBar } from "./NativeAppBar.android";
import { useControlTheme } from "./useControlTheme";
import { useToolbarLayout } from "./useToolbarLayout";

const SEARCH_ICON = require("../../../assets/icons/search.xml");
const FILTER_ICON = require("../../../assets/icons/filter.xml");
// Compose draws these, so each filter glyph a bar can show needs a vector here.
const FILTER_GLYPHS: Partial<Record<Extract<AppSymbolName, string>, number>> = {
  "line.3.horizontal.decrease.circle": FILTER_ICON,
  "line.3.horizontal.decrease.circle.fill": require("../../../assets/icons/filter-filled.xml"),
  folder: require("../../../assets/icons/folder.xml"),
  "folder.fill": require("../../../assets/icons/folder-filled.xml"),
  "server.rack": require("../../../assets/icons/server.xml"),
};
// Every bar keeps these filter slots; see WorkspaceAppBarView.
const FILTER_SLOTS = ["leading", "trailing"] as const;
// Material TopAppBar: 48dp icon buttons, the last one 4dp from the end.
const ACTION_SIZE = 48;
const ACTION_END_INSET = 4;

export interface WorkspaceAppBarProps {
  readonly title: string;
  readonly titleContent?: ReactNode;
  readonly search?: {
    readonly accessibilityLabel: string;
    readonly active: boolean;
    readonly field: ReactNode;
    readonly onOpen: () => void;
    readonly onClose: () => void;
  };
  /** Stay trailing while searching, so they never move and still narrow the results. */
  readonly filters?: ReadonlyArray<WorkspaceAppBarFilter>;
}

interface WorkspaceAppBarFilter {
  readonly accessibilityLabel: string;
  /** Needs a glyph in FILTER_GLYPHS. */
  readonly icon: AppSymbolName;
  /** Tints the glyph, such as for an applied filter. */
  readonly selected: boolean;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
}

function createWorkspaceAppBarStore() {
  let owner: object | null = null;
  let content: WorkspaceAppBarProps | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => content,
    set: (nextOwner: object, next: WorkspaceAppBarProps) => {
      owner = nextOwner;
      content = next;
      emit();
    },
    clear: (previousOwner: object) => {
      if (owner !== previousOwner) return;
      owner = null;
      content = null;
      emit();
    },
  };
}

const WorkspaceAppBarStoreContext = createContext<ReturnType<
  typeof createWorkspaceAppBarStore
> | null>(null);

/**
 * Hosts one app bar above a set of workspace tab panes, so a tab switch swaps the bar's contents
 * instead of mounting a Compose bar per pane. The shown tab projects its contents into it.
 */
export function WorkspaceAppBarScope(props: {
  readonly children: ReactNode;
  /** Off, panes draw their own bars; the children keep their place so toggling keeps their state. */
  readonly enabled?: boolean;
}) {
  const [store] = useState(createWorkspaceAppBarStore);
  const enabled = props.enabled ?? true;
  return (
    <WorkspaceAppBarStoreContext value={enabled ? store : null}>
      {enabled ? <WorkspaceAppBarHost /> : null}
      {props.children}
    </WorkspaceAppBarStoreContext>
  );
}

function WorkspaceAppBarHost() {
  const store = use(WorkspaceAppBarStoreContext)!;
  const content = useSyncExternalStore(store.subscribe, store.get, store.get);
  return <WorkspaceAppBarView {...(content ?? { title: "" })} />;
}

export function useHasWorkspaceAppBar() {
  return use(WorkspaceAppBarStoreContext) !== null;
}

/** Shows a tab's header in the enclosing scope's bar, or inline outside one. */
export function WorkspaceAppBar(props: WorkspaceAppBarProps) {
  const store = use(WorkspaceAppBarStoreContext);
  const [owner] = useState(() => ({}));
  // A retained tab stays mounted while hidden and still re-renders, so only the shown tab writes.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- projects this tab's header into the out-of-tree workspace bar after every commit
  useLayoutEffect(() => {
    if (tabActive) store?.set(owner, props);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the workspace bar when this tab hides or unmounts
  useLayoutEffect(
    () => (store && tabActive ? () => store.clear(owner) : undefined),
    [store, owner, tabActive],
  );
  return store ? null : <WorkspaceAppBarView {...props} />;
}

/**
 * Every tab draws the same bar, so a switch only changes its contents. The actions are Compose nodes
 * and the title host keeps one height: React Native content hosted in Compose lags Compose's layout
 * by a frame whenever its size changes, which showed as the filter jumping between tabs.
 */
function WorkspaceAppBarView(props: WorkspaceAppBarProps) {
  const gt = useGT();
  const { search } = props;
  const filters = props.filters?.slice(-FILTER_SLOTS.length) ?? [];
  const searching = search?.active === true;
  const { colors } = useControlTheme();
  const tint = colors["--color-header-foreground"];
  const selectedTint = colors["--color-primary"];
  const { height, paddingTop, paddingBottom } = useToolbarLayout();
  // Filters fill the trailing slots, so a bar with one keeps it at the edge.
  const filterSlots = FILTER_SLOTS.map((slot, index) => ({
    slot,
    filter: filters[index - (FILTER_SLOTS.length - filters.length)],
  }));
  const filterMenu = (slot: string, filter: WorkspaceAppBarFilter) => (
    <AndroidAnchoredMenu
      key={slot}
      actions={filter.actions}
      onPressAction={({ nativeEvent }) => filter.onSelect(nativeEvent.event)}
    >
      {(open) =>
        searching ? (
          <AndroidHeaderIconButton
            accessibilityLabel={filter.accessibilityLabel}
            icon={filter.icon}
            highlighted={filter.selected}
            onPress={open}
          />
        ) : (
          // The bar draws the icon; this takes the touch so the menu can anchor to the slot.
          <Pressable
            accessibilityLabel={filter.accessibilityLabel}
            accessibilityRole="button"
            android_ripple={{ borderless: true, radius: 20 }}
            onPress={open}
            style={{ width: ACTION_SIZE, height: ACTION_SIZE }}
          />
        )
      }
    </AndroidAnchoredMenu>
  );
  const filterMenus = filterSlots.flatMap(({ slot, filter }) =>
    filter ? [filterMenu(slot, filter)] : [],
  );
  return (
    <View className="bg-header" style={{ paddingTop, paddingBottom }}>
      {searching ? (
        <View
          className="flex-row items-center gap-1"
          style={{
            height,
            paddingStart: ACTION_END_INSET,
            paddingEnd: filterMenus.length > 0 ? ACTION_END_INSET : 16,
          }}
        >
          <AndroidHeaderIconButton
            accessibilityLabel={gt`Close search`}
            icon="arrow.left"
            onPress={search.onClose}
          />
          {search.field}
          {filterMenus}
        </View>
      ) : (
        <View>
          <NativeAppBar
            title={
              <RNHostView matchContents={{ vertical: true }}>
                <View
                  collapsable={false}
                  className="justify-center"
                  style={{ height: ACTION_SIZE }}
                >
                  {props.titleContent ?? (
                    <AppText textRole="title" numberOfLines={1} className="text-header-foreground">
                      {props.title}
                    </AppText>
                  )}
                </View>
              </RNHostView>
            }
            // Every slot always exists: Expo UI applies a child insert or removal a frame before the
            // other children's new props, so changing the slot count drew the wrong glyph mid-switch.
            // An unused leading slot collapses instead.
            nativeActions={
              <>
                {/* Not a Compose button: a disabled one would stay in the accessibility tree unnamed. */}
                <Box contentAlignment="center" modifiers={[size(ACTION_SIZE, ACTION_SIZE)]}>
                  <Icon source={SEARCH_ICON} size={24} tint={search ? tint : "transparent"} />
                </Box>
                {filterSlots.map(({ slot, filter }) => (
                  <Box
                    key={slot}
                    contentAlignment="center"
                    modifiers={[size(filter || slot === "trailing" ? ACTION_SIZE : 0, ACTION_SIZE)]}
                  >
                    <Icon
                      source={
                        (typeof filter?.icon === "string"
                          ? FILTER_GLYPHS[filter.icon]
                          : undefined) ?? FILTER_ICON
                      }
                      size={24}
                      tint={filter ? (filter.selected ? selectedTint : tint) : "transparent"}
                    />
                  </Box>
                ))}
              </>
            }
          />
          {search ? (
            <Pressable
              accessibilityLabel={search.accessibilityLabel}
              accessibilityRole="button"
              android_ripple={{ borderless: true, radius: 20 }}
              onPress={search.onOpen}
              className="absolute"
              style={{
                // Left of the filter slots: the trailing one always, the leading one when it holds a filter.
                right: ACTION_END_INSET + ACTION_SIZE * Math.max(1, filters.length),
                top: (height - ACTION_SIZE) / 2,
                width: ACTION_SIZE,
                height: ACTION_SIZE,
              }}
            />
          ) : null}
          {filters.length > 0 ? (
            <View
              className="absolute flex-row"
              style={{ right: ACTION_END_INSET, top: (height - ACTION_SIZE) / 2 }}
            >
              {filterMenus}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
