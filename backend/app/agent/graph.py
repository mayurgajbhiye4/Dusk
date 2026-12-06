"""LangGraph execution graph.

retrieve -> evaluate -> generate
               |
               +-> retrieve with the queries the grader wrote, while the evidence is
                   insufficient and retries remain. Each evaluate also sets aside the
                   sources the grader marked off-topic.
"""

from langgraph.graph import END, StateGraph

from app.agent.nodes import (
    evaluate_evidence_node,
    generate_node,
    retrieve_node,
    route_after_evaluation,
)
from app.agent.state import ResearchChatState


def build_graph():
    workflow = StateGraph(ResearchChatState)

    workflow.add_node("retrieve", retrieve_node)
    workflow.add_node("evaluate", evaluate_evidence_node)
    workflow.add_node("generate", generate_node)

    workflow.set_entry_point("retrieve")
    workflow.add_edge("retrieve", "evaluate")
    workflow.add_conditional_edges(
        "evaluate",
        route_after_evaluation,
        {"retrieve": "retrieve", "generate": "generate"},
    )
    workflow.add_edge("generate", END)

    return workflow.compile()
