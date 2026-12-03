"""Hierarchical Mind Map builder and contextual prompt generator."""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from app.graph.engine import MEMORY_RELATIONSHIPS, RESEARCH_RELATIONSHIPS

STRUCTURAL_RELATIONS = {"MENTIONS", "EXTRACTED_FROM", *MEMORY_RELATIONSHIPS}

AGREE_RELATIONS = {
    "SUPPORTS",
    "EXTENDS",
    "ENABLES",
    "OUTPERFORMS",
    "COMPLEMENTS",
    "BUILDS_ON",
    "IMPROVES",
}

OPPOSE_RELATIONS = {
    "CONTRADICTS",
    "CONTRASTS_WITH",
    "LIMITED_BY",
    "CONFLICTS_WITH",
    "REFUTES",
}


def pretty_relation(relationship: str) -> str:
    return (relationship or "").replace("_", " ").strip().lower()


def relation_tone(relationship: str) -> str:
    rel = (relationship or "").upper()
    if rel in AGREE_RELATIONS:
        return "agree"
    if rel in OPPOSE_RELATIONS:
        return "oppose"
    return "neutral"


def is_concept_relation(relationship: str) -> bool:
    rel = (relationship or "").upper()
    if not rel or rel in STRUCTURAL_RELATIONS:
        return False
    return rel in RESEARCH_RELATIONSHIPS or rel not in STRUCTURAL_RELATIONS


def build_mindmap_prompt(entity_label: str, root_label: str | None = None) -> str:
    """Build the NotebookLM-style contextual discussion prompt for a clicked mind-map entity."""
    entity = " ".join((entity_label or "").split()).strip()
    root = " ".join((root_label or "").split()).strip()
    if not entity:
        return f"Discuss what these sources say about {root}." if root else ""
    if not root or entity.lower() == root.lower():
        return f"Discuss what these sources say about {entity}."
    return f"Discuss what these sources say about {entity}, in the larger context of {root}."


def build_mindmaps_from_graph(
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    source_ids: set[str] | None = None,
    max_depth: int = 3,
    max_neighbors: int = 6,
    max_sources: int = 3,
) -> list[dict[str, Any]]:
    """Build expandable hierarchical mind maps from raw Neo4j graph nodes and edges."""
    node_map: dict[str, dict[str, Any]] = {}
    source_titles: dict[str, str] = {}

    for raw in nodes or []:
        nid = raw.get("id")
        if not nid:
            continue
        ntype = str(raw.get("type") or "Concept")
        lower_type = ntype.lower()
        is_source = lower_type == "document"
        is_user = lower_type == "user"
        label = str(raw.get("label") or nid)
        if is_source:
            source_titles[nid] = label
        node_map[nid] = {
            "id": nid,
            "label": label,
            "type": ntype,
            "description": (raw.get("description") or "").strip() or None,
            "is_source": is_source,
            "is_user": is_user,
            "source_ids": [nid] if is_source else [],
            "degree": 0,
        }

    # Index mentions and concept edges
    concept_edges: list[dict[str, Any]] = []
    seen_edges: set[tuple[str, str, str]] = set()
    for raw_edge in edges or []:
        src_id = raw_edge.get("source")
        tgt_id = raw_edge.get("target")
        rel = str(raw_edge.get("relationship") or "")
        if not src_id or not tgt_id or not rel or src_id == tgt_id:
            continue
        src = node_map.get(src_id)
        tgt = node_map.get(tgt_id)
        if not src or not tgt or src["is_user"] or tgt["is_user"]:
            continue
        edge_key = (src_id, tgt_id, rel)
        if edge_key in seen_edges:
            continue
        seen_edges.add(edge_key)

        if rel == "MENTIONS" and src["is_source"] and not tgt["is_source"]:
            if src_id not in tgt["source_ids"]:
                tgt["source_ids"].append(src_id)
            src["degree"] += 1
            tgt["degree"] += 1
            continue

        if not is_concept_relation(rel) or src["is_source"] or tgt["is_source"]:
            continue

        src["degree"] += 1
        tgt["degree"] += 1
        concept_edges.append(
            {
                "source": src_id,
                "target": tgt_id,
                "relationship": rel,
                "description": (raw_edge.get("description") or "").strip() or None,
            }
        )

    # Optional scope filter by source_ids
    if source_ids is not None:
        allowed_concept_ids = {
            nid
            for nid, n in node_map.items()
            if not n["is_source"]
            and not n["is_user"]
            and any(sid in source_ids for sid in n["source_ids"])
        }
        concept_edges = [
            e
            for e in concept_edges
            if e["source"] in allowed_concept_ids and e["target"] in allowed_concept_ids
        ]

    # Build concept adjacency list
    adj: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for edge in concept_edges:
        src = node_map[edge["source"]]
        tgt = node_map[edge["target"]]
        adj[src["id"]].append(
            {
                "other": tgt,
                "relationship": edge["relationship"],
                "description": edge["description"],
                "outgoing": True,
            }
        )
        adj[tgt["id"]].append(
            {
                "other": src,
                "relationship": edge["relationship"],
                "description": edge["description"],
                "outgoing": False,
            }
        )

    for neighbor_list in adj.values():
        neighbor_list.sort(key=lambda item: (-item["other"]["degree"], item["other"]["label"]))

    def build_source_leaves(
        node: dict[str, Any],
        path_prefix: str,
        root_label: str,
        collected_sources: set[str],
    ) -> list[dict[str, Any]]:
        leaves: list[dict[str, Any]] = []
        seen_src: set[str] = set()
        for sid in node["source_ids"]:
            if source_ids is not None and sid not in source_ids:
                continue
            collected_sources.add(sid)
            if sid in seen_src or len(leaves) >= max_sources:
                continue
            seen_src.add(sid)
            title = source_titles.get(sid)
            if not title:
                continue
            leaves.append(
                {
                    "id": f"{path_prefix}::src::{sid}",
                    "label": title,
                    "kind": "source",
                    "edge_label": "mentioned in",
                    "source_id": sid,
                    "sample_prompt": build_mindmap_prompt(title, root_label),
                    "children": [],
                }
            )
        return leaves

    def build_branch(
        node: dict[str, Any],
        path_prefix: str,
        depth: int,
        visited: set[str],
        root_label: str,
        collected_concepts: set[str],
        collected_sources: set[str],
        edge_meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        collected_concepts.add(node["id"])
        node_key = f"{path_prefix}::{node['id']}"
        children: list[dict[str, Any]] = []

        if depth < max_depth:
            seen_neighbors: set[str] = set()
            added = 0
            for neighbor in adj.get(node["id"], []):
                if added >= max_neighbors:
                    break
                other = neighbor["other"]
                if other["id"] in visited or other["id"] in seen_neighbors:
                    continue
                seen_neighbors.add(other["id"])
                next_visited = set(visited)
                next_visited.add(other["id"])
                children.append(
                    build_branch(
                        other,
                        node_key,
                        depth + 1,
                        next_visited,
                        root_label,
                        collected_concepts,
                        collected_sources,
                        {
                            "relationship": neighbor["relationship"],
                            "description": neighbor["description"],
                        },
                    )
                )
                added += 1

        children.extend(build_source_leaves(node, node_key, root_label, collected_sources))

        return {
            "id": node_key,
            "label": node["label"],
            "kind": "concept",
            "entity_id": node["id"],
            "entity_type": node["type"],
            "description": (edge_meta or {}).get("description") or node["description"],
            "edge_label": pretty_relation(edge_meta["relationship"]) if edge_meta else None,
            "tone": relation_tone(edge_meta["relationship"]) if edge_meta else None,
            "sample_prompt": build_mindmap_prompt(node["label"], root_label),
            "children": children,
        }

    seen_relations: set[str] = set()
    scored_items: list[tuple[int, str, dict[str, Any]]] = []

    for edge in concept_edges:
        src = node_map[edge["source"]]
        tgt = node_map[edge["target"]]
        rel = edge["relationship"]
        map_id = f"{src['id']}::{rel}::{tgt['id']}"
        if map_id in seen_relations:
            continue
        seen_relations.add(map_id)

        rel_label = pretty_relation(rel)
        tone = relation_tone(rel)
        title = f"{src['label']} → {tgt['label']}"
        root_label = f"{src['label']} · {rel_label} · {tgt['label']}"

        collected_concepts: set[str] = {src["id"], tgt["id"]}
        collected_sources: set[str] = set()
        seed_visited: set[str] = {src["id"], tgt["id"]}

        left_branch = build_branch(
            src,
            f"{map_id}::L",
            1,
            seed_visited,
            root_label,
            collected_concepts,
            collected_sources,
        )
        right_branch = build_branch(
            tgt,
            f"{map_id}::R",
            1,
            seed_visited,
            root_label,
            collected_concepts,
            collected_sources,
            {"relationship": rel, "description": edge["description"]},
        )

        root_node = {
            "id": f"{map_id}::root",
            "label": root_label,
            "kind": "root",
            "tone": tone,
            "description": edge["description"],
            "sample_prompt": build_mindmap_prompt(root_label),
            "children": [left_branch, right_branch],
        }

        score = src["degree"] + tgt["degree"] + len(collected_concepts)
        scored_items.append(
            (
                -score,
                title,
                {
                    "id": map_id,
                    "title": title,
                    "relation_label": rel_label,
                    "relationship": rel,
                    "tone": tone,
                    "description": edge["description"],
                    "source_label": src["label"],
                    "target_label": tgt["label"],
                    "source_ids": sorted(collected_sources),
                    "concept_count": len(collected_concepts),
                    "root": root_node,
                },
            )
        )

    scored_items.sort(key=lambda entry: (entry[0], entry[1]))
    return [entry[2] for entry in scored_items]
