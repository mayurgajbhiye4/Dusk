"""Unit tests for backend Mind Map builder and contextual sample prompt generator."""

from app.graph.mindmap import build_mindmap_prompt, build_mindmaps_from_graph


def test_build_mindmap_prompt_with_larger_context():
    prompt = build_mindmap_prompt(
        "Ancient Philosophies of Life",
        "Philosophical & Practical Paths to Well-Being and Happiness",
    )
    assert prompt == (
        "Discuss what these sources say about Ancient Philosophies of Life, "
        "in the larger context of Philosophical & Practical Paths to Well-Being and Happiness."
    )


def test_build_mindmap_prompt_root_or_same_label():
    assert (
        build_mindmap_prompt(
            "Philosophical & Practical Paths to Well-Being and Happiness",
            "Philosophical & Practical Paths to Well-Being and Happiness",
        )
        == "Discuss what these sources say about Philosophical & Practical Paths to Well-Being and Happiness."
    )
    assert build_mindmap_prompt("Stoicism") == "Discuss what these sources say about Stoicism."


def test_build_mindmaps_from_graph_hierarchy_and_prompts():
    nodes = [
        {"id": "u1", "label": "You", "type": "User"},
        {"id": "s1", "label": "Philosophy Compendium", "type": "Document"},
        {"id": "c1", "label": "Ancient Philosophies of Life", "type": "Concept"},
        {"id": "c2", "label": "Stoicism", "type": "Concept"},
        {"id": "c3", "label": "Equanimity", "type": "Concept"},
    ]
    edges = [
        {"source": "s1", "target": "c1", "relationship": "MENTIONS"},
        {"source": "s1", "target": "c2", "relationship": "MENTIONS"},
        {"source": "s1", "target": "c3", "relationship": "MENTIONS"},
        {
            "source": "c2",
            "target": "c1",
            "relationship": "PART_OF",
            "description": "Stoicism is a major branch of ancient philosophy.",
        },
        {"source": "c2", "target": "c3", "relationship": "ENABLES"},
    ]

    mindmaps = build_mindmaps_from_graph(nodes, edges)
    assert len(mindmaps) == 2

    top = mindmaps[0]
    assert top["source_ids"] == ["s1"]
    assert top["concept_count"] == 3
    root = top["root"]
    assert root["kind"] == "root"
    assert root["sample_prompt"].startswith("Discuss what these sources say about ")
    assert len(root["children"]) == 2

    first_child = root["children"][0]
    assert first_child["sample_prompt"] == build_mindmap_prompt(first_child["label"], root["label"])


def test_build_mindmaps_scopes_by_source_ids():
    nodes = [
        {"id": "s1", "label": "Doc 1", "type": "Document"},
        {"id": "s2", "label": "Doc 2", "type": "Document"},
        {"id": "a", "label": "Alpha", "type": "Concept"},
        {"id": "b", "label": "Beta", "type": "Concept"},
        {"id": "c", "label": "Gamma", "type": "Concept"},
    ]
    edges = [
        {"source": "s1", "target": "a", "relationship": "MENTIONS"},
        {"source": "s1", "target": "b", "relationship": "MENTIONS"},
        {"source": "s2", "target": "c", "relationship": "MENTIONS"},
        {"source": "a", "target": "b", "relationship": "SUPPORTS"},
        {"source": "b", "target": "c", "relationship": "USES"},
    ]

    scoped = build_mindmaps_from_graph(nodes, edges, source_ids={"s1"})
    assert len(scoped) == 1
    assert scoped[0]["title"] == "Alpha → Beta"
    assert scoped[0]["source_ids"] == ["s1"]
