import { act, render, type Screen } from "../../test/render";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { isMacPlatform } from "~/lib/utils";

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  ProjectScriptEditorDialog,
  type ProjectScriptEditorRequest,
} from "./projectScriptEditor";

const onSubmit = vi.fn<Parameters<typeof ProjectScriptEditorDialog>[0]["onSubmit"]>();
const onClose = vi.fn();
const onDelete = vi.fn();

function request(name: string, error?: string): ProjectScriptEditorRequest {
  return {
    scriptId: name,
    initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name, command: `run-${name}` },
    ...(error === undefined ? {} : { error }),
  };
}

const open = (screen: Screen, nextRequest: ProjectScriptEditorRequest, workspaceNoun?: string) =>
  screen.rerender(
    <StrictMode>
      <ProjectScriptEditorDialog
        environmentId={EnvironmentId.make("test")}
        {...(workspaceNoun === undefined ? {} : { workspaceNoun })}
        request={nextRequest}
        scripts={[]}
        onSubmit={onSubmit}
        onClose={onClose}
        onDelete={onDelete}
      />
    </StrictMode>,
  );

const submit = () => document.querySelector("form")!.requestSubmit();

function setup() {
  onSubmit.mockReset();
  onClose.mockReset();
  onDelete.mockReset();
}

describe("project action editor save lifecycle", () => {
  it.each([
    [undefined, "worktree"],
    ["workspace", "workspace"],
  ])("saves the settle action using %s terminology", async (workspaceNoun, expectedNoun) => {
    setup();
    await using screen = await render(null);
    onSubmit.mockResolvedValue(AsyncResult.success(undefined));
    await open(screen, request("build"), workspaceNoun);
    const settleLabel = [...document.querySelectorAll("label")].find(
      (label) =>
        label.textContent === `Run in the thread's ${expectedNoun} when the thread settles`,
    );
    expect(settleLabel).toBeDefined();
    await act(async () => {
      settleLabel!.click();
    });
    await act(async () => submit());
    expect(onSubmit).toHaveBeenCalledWith(
      "build",
      expect.objectContaining({ runOnSettle: true }),
      expect.any(Function),
      false,
    );
  });
});

describe("project action editor keybinding capture", () => {
  it("captures modified shortcuts, clears on bare Backspace/Delete, ignores IME composition, and lets bare Escape close", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, { scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT });
    await expect.element(page.getByRole("dialog")).toBeVisible();

    const field = page.getByLabelText("Keybinding");
    await expect.element(field).toHaveAttribute("data-keybinding-capture", "");
    await field.click();
    await expect.element(field).toHaveFocus();

    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${mod}>}{Backspace}{/${mod}}`);
    await expect.element(field).toHaveValue("mod+backspace");
    await userEvent.keyboard("{Backspace}");
    await expect.element(field).toHaveValue("");

    await userEvent.keyboard("{Alt>}{Delete}{/Alt}");
    await expect.element(field).toHaveValue("alt+delete");
    await userEvent.keyboard("{Delete}");
    await expect.element(field).toHaveValue("");

    await userEvent.keyboard("{Shift>}{Escape}{/Shift}");
    await expect.element(field).toHaveValue("shift+esc");
    expect(onClose).not.toHaveBeenCalled();

    for (const composition of [
      { key: "a", isComposing: true },
      { key: "a", isComposing: false, keyCode: 229 },
    ]) {
      const keydown = new KeyboardEvent("keydown", {
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      await act(() => {
        field.element().dispatchEvent(keydown);
      });
      expect(keydown.defaultPrevented).toBe(false);
      await expect.element(field).toHaveValue("shift+esc");
    }

    await userEvent.keyboard("{Escape}");
    await expect.element(field).toHaveValue("shift+esc");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("project action editor delete", () => {
  it("names the saved action in the delete confirmation after the name was edited", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, {
      scriptId: "test",
      initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name: "Test", command: "bun test" },
    });
    await expect.element(page.getByRole("dialog")).toBeVisible();
    const nameField = page.getByLabelText("Name");
    await expect.element(nameField).toHaveValue("Test");
    await nameField.fill("Lint");
    (page.getByRole("button", { name: "Delete", exact: true }).element() as HTMLElement).click();

    await expect.element(page.getByText('Delete action "Test"?')).toBeVisible();
  });
});
