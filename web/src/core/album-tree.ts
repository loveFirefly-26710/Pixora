import type { Album } from "./types";

export interface AlbumNode {
  album: Album;
  depth: number;
  path: string;
  ancestors: number[];
  siblings: Album[];
}

export function albumTree(albums: Album[]): AlbumNode[] {
  const groups = new Map<number, Album[]>();
  const known = new Set(albums.map(a => a.id));
  for (const album of albums) {
    const key = album.parent_id && known.has(album.parent_id) ? album.parent_id : 0;
    const group = groups.get(key) ?? [];
    group.push(album);
    groups.set(key, group);
  }
  for (const group of groups.values()) group.sort((a,b) => a.sort_order-b.sort_order || a.id-b.id);
  const nodes: AlbumNode[] = [];
  const visited = new Set<number>();
  function visit(album: Album, ancestors: number[], prefix: string, siblings: Album[]) {
    if (visited.has(album.id)) return;
    visited.add(album.id);
    const path = prefix + album.name;
    nodes.push({album, depth: ancestors.length, path, ancestors, siblings});
    const children = groups.get(album.id) ?? [];
    for (const child of children) visit(child, [...ancestors, album.id], path + " / ", children);
  }
  const roots = groups.get(0) ?? [];
  for (const root of roots) visit(root, [], "", roots);
  for (const orphan of albums) if (!visited.has(orphan.id)) visit(orphan, [], "", [orphan]);
  return nodes;
}

export function destinations(nodes: AlbumNode[], id: number) {
  const depth = nodes.find(n => n.album.id === id)?.depth ?? 0;
  const height = nodes.reduce((h,n) => n.ancestors.includes(id) ? Math.max(h,n.depth-depth+1) : h, 1);
  return nodes.filter(n => n.album.id !== id && !n.ancestors.includes(id) && n.depth+1+height <= 8);
}
