import { describe, expect, it } from "vitest";
import type { DecryptedFolder } from "@vault/vault-client";
import { canDrop, canMoveFolder, canMoveFolders, isWithin, scrollStep, topFolders } from "./dnd";

const folder = (id: string, parentId: string | null): DecryptedFolder => ({
  id,
  name: id,
  parentId,
  revision: 1,
  version: id,
  updatedAt: "2026-12-04T00:00:00Z",
  deletedAt: null,
});
// work > clients > acme ; home
const folders = [folder("work", null), folder("clients", "work"), folder("acme", "clients"), folder("home", null)];

describe("folder moves", () => {
  it("knows what sits below a folder", () => {
    expect(isWithin(folders, "acme", "work")).toBe(true);
    expect(isWithin(folders, "work", "acme")).toBe(false);
    expect(isWithin(folders, null, "work")).toBe(false);
  });

  it("refuses moving a folder into itself, below itself, or where it already is", () => {
    expect(canMoveFolder(folders, "work", "work")).toBe(false);
    expect(canMoveFolder(folders, "work", "acme")).toBe(false);
    expect(canMoveFolder(folders, "clients", "work")).toBe(false);
    expect(canMoveFolder(folders, "home", null)).toBe(false);
  });

  it("allows moving into another branch or to the top level", () => {
    expect(canMoveFolder(folders, "clients", "home")).toBe(true);
    expect(canMoveFolder(folders, "acme", null)).toBe(true);
    expect(canMoveFolder(folders, "home", "acme")).toBe(true);
  });

  it("survives a parent cycle", () => {
    const loop = [folder("a", "b"), folder("b", "a"), folder("c", null)];
    expect(canMoveFolder(loop, "c", "a")).toBe(true);
    expect(canMoveFolder(loop, "a", "b")).toBe(false);
  });

  it("accepts item drags anywhere and checks folder drags", () => {
    expect(canDrop(folders, { kind: "items", ids: ["x"] }, "work")).toBe(true);
    expect(canDrop(folders, { kind: "items", ids: [] }, "work")).toBe(false);
    expect(canDrop(folders, { kind: "folders", ids: ["work"] }, "acme")).toBe(false);
    expect(canDrop(folders, { kind: "folders", ids: ["acme", "home"] }, "work")).toBe(true);
    expect(canDrop(folders, null, "work")).toBe(false);
  });

  it("moves only the top folders of a selection", () => {
    expect(topFolders(folders, ["acme", "work", "home"])).toEqual(["work", "home"]);
    expect(topFolders(folders, ["clients", "acme"])).toEqual(["clients"]);
    expect(topFolders(folders, ["gone"])).toEqual([]);
  });

  it("checks a multi-folder move as a whole", () => {
    // Not into one of the moving folders or below it.
    expect(canMoveFolders(folders, ["home", "work"], "acme")).toBe(false);
    // At least one folder must actually move.
    expect(canMoveFolders(folders, ["work", "home"], null)).toBe(false);
    expect(canMoveFolders(folders, ["clients"], "work")).toBe(false);
    expect(canMoveFolders(folders, ["acme", "home"], null)).toBe(true);
    expect(canMoveFolders(folders, ["clients", "acme"], "home")).toBe(true);
    expect(canMoveFolders(folders, [], null)).toBe(false);
  });
});

describe("scrolling while dragging", () => {
  it("scrolls up near the top, down near the bottom, faster at the edge, not in between", () => {
    // A 300px area from 100 to 400: 48px edge zones.
    expect(scrollStep(250, 100, 400)).toBe(0);
    expect(scrollStep(100, 100, 400)).toBe(-18);
    expect(scrollStep(130, 100, 400)).toBeLessThan(0);
    expect(scrollStep(130, 100, 400)).toBeGreaterThan(-18);
    expect(scrollStep(400, 100, 400)).toBe(18);
    expect(scrollStep(370, 100, 400)).toBeGreaterThan(0);
    expect(scrollStep(50, 100, 400)).toBe(0); // outside the area
  });

  it("keeps the edge zones to a third of a small area", () => {
    expect(scrollStep(140, 100, 160)).toBe(0); // middle of a 60px area
    expect(scrollStep(105, 100, 160)).toBeLessThan(0);
  });
});
