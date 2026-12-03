"""Formatting for knowledge graph evidence (kept free of Neo4j imports so it is cheap to use anywhere)."""

from typing import Any

MAX_RELATIONS = 12


def _iter_entity_neighbors(entities: list[dict[str, Any]]):
    for ent in entities:
        for nb in ent.get("neighbors", []):
            yield ent, nb


def _build_relation_entry(
    ent: dict[str, Any],
    nb: dict[str, Any],
    definitions: dict[str, str],
) -> tuple[tuple[str, str, str], dict[str, Any]] | None:
    rel = nb.get("relationship")
    if not rel or not nb.get("label"):
        return None
    here = (ent["label"], ent.get("type") or "Concept")
    there = (nb["label"], nb.get("type") or "Concept")
    (source, source_type), (target, target_type) = (
        (here, there) if nb.get("outgoing", True) else (there, here)
    )
    key = (source.lower(), rel, target.lower())
    entry = {
        "source": source,
        "source_type": source_type,
        "relationship": rel,
        "target": target,
        "target_type": target_type,
        "description": (nb.get("description") or "").strip()[:240],
        "definition": definitions.get(rel, ""),
    }
    return key, entry


def relations_from_entities(
    entities: list[dict[str, Any]],
    definitions: dict[str, str] | None = None,
    limit: int = MAX_RELATIONS,
) -> list[dict[str, Any]]:
    """Directed, de-duplicated relations between matched entities and their neighbours, numbered R1, R2, ...

    The model may only point at these ids when it names how concepts connect, so every relation it shows
    is an edge that really is in the user's graph. `definitions` maps a relation name to its one-line meaning.
    """
    defs = definitions or {}
    relations: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()
    for ent, nb in _iter_entity_neighbors(entities):
        built = _build_relation_entry(ent, nb, defs)
        if built is None or built[0] in seen:
            continue
        key, entry = built
        seen.add(key)
        relations.append({"id": f"R{len(relations) + 1}", **entry})
        if len(relations) >= limit:
            return relations
    return relations


def format_graph_facts(evidence: dict[str, Any]) -> str:
    """Readable fact lines for the LLM prompt, one per matched entity, then the numbered relations."""
    lines = []
    for ent in evidence.get("entities", []):
        line = f"- {ent['label']} ({ent.get('type') or 'Concept'})"
        titles = [d.get("title") for d in ent.get("documents", []) if d.get("title")]
        if titles:
            line += " — mentioned in: " + ", ".join(f"'{t}'" for t in titles)
        neighbors = [
            f"{nb['label']} ({nb.get('type') or 'Concept'})" for nb in ent.get("neighbors", [])
        ]
        if neighbors:
            line += "; related to: " + ", ".join(neighbors)
        lines.append(line)
    relations = evidence.get("relations") or []
    if relations:
        lines.append("Relations:")
        for r in relations:
            line = f"{r['id']}: {r['source']} ({r['source_type']}) —{r['relationship']}→ {r['target']} ({r['target_type']})"
            if r.get("description"):
                line += f" — {r['description']}"
            lines.append(line)
    return "\n".join(lines)
