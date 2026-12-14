import type { ZipMember } from "./centralDirectory";

/**
 * Group a flat member list into a nested directory tree. Member paths use
 * `/` separators; directory members (trailing-slash entries) are folded
 * into the tree as directories, and a path a previous member already
 * claimed renders once — first entry wins.
 */

export type MemberNodeType = "directory" | "file";

export interface MemberNode {
  id: string;
  name: string;
  /** Full member path, directories without the trailing slash. */
  path: string;
  type: MemberNodeType;
  children?: MemberNode[];
  /** The archive member a file node stands for. */
  member?: ZipMember;
}

/** Member-path segments that never produce tree nodes. */
const SKIPPED_SEGMENTS = new Set(["", ".", ".."]);

export function buildMemberTree(members: ZipMember[]): MemberNode[] {
  const root: MemberNode[] = [];
  const nodesByPath = new Map<string, MemberNode>();

  for (const member of members) {
    const segments = member.name.split("/");

    let level: MemberNode[] = root;
    let currentPath = "";

    for (const [index, rawSegment] of segments.entries()) {
      if (SKIPPED_SEGMENTS.has(rawSegment)) continue;
      const segment = rawSegment;
      const isLastSegment = index === segments.length - 1;

      currentPath = currentPath ? `${currentPath}/${segment}` : segment;

      const isLeaf = isLastSegment && !member.directory;
      if (!isLeaf) {
        // An interior segment (or a directory member's own entry): ensure a
        // directory node exists at this level and descend into it.
        let directory = level.find(
          (node) => node.type === "directory" && node.path === currentPath,
        );
        if (!directory) {
          // A file member already claims this path — the collision stays a
          // single node, and the earlier member's children (none) stand.
          const claimed = nodesByPath.get(currentPath);
          if (claimed && claimed.type === "file") continue;
          directory = {
            id: `dir:${currentPath}`,
            name: segment,
            path: currentPath,
            type: "directory",
            children: [],
          };
          level.push(directory);
          nodesByPath.set(currentPath, directory);
        }
        level = directory.children!;
        continue;
      }

      // A file member: skip paths a previous member already claimed —
      // a file and a directory sharing one path render as the directory.
      if (nodesByPath.has(currentPath)) continue;
      const file: MemberNode = {
        id: `member:${currentPath}`,
        name: segment,
        path: currentPath,
        type: "file",
        member,
      };
      level.push(file);
      nodesByPath.set(currentPath, file);
    }
  }

  sortMemberNodes(root);
  return root;
}

function sortMemberNodes(nodes: MemberNode[]) {
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const node of nodes) {
    if (node.children) sortMemberNodes(node.children);
  }
}
