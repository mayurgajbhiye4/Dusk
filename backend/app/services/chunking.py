_SEPARATORS = ("\n\n", "\n", " ")


def _find_break_point(text: str, start: int, end: int) -> int:
    """Find the rightmost preferred separator in text[start:end], falling back to end."""
    for sep in _SEPARATORS:
        break_point = text.rfind(sep, start, end)
        if break_point > start:
            return break_point
    return end


def _next_start(start: int, break_point: int, overlap: int) -> int:
    """Advance start accounting for overlap while guaranteeing strictly monotonic progress."""
    candidate = break_point - overlap if break_point > start + overlap else break_point
    return max(candidate, start + 1)


def chunk_text(
    text: str,
    max_chunk_size: int = 1500,
    overlap: int = 200,
    chunk_size: int | None = None,
    chunk_overlap: int | None = None,
) -> list[str]:
    """
    Split text into overlapping chunks using a simple character-based approach.
    Prioritizes splitting on double newlines, then single newlines, then spaces.

    In a full production environment, this should use a proper tokenizer
    like tiktoken or LangChain's RecursiveCharacterTextSplitter.
    """
    if chunk_size is not None:
        max_chunk_size = chunk_size
    if chunk_overlap is not None:
        overlap = chunk_overlap

    if not text:
        return []

    chunks = []
    start = 0
    text_len = len(text)

    while start < text_len:
        end = min(start + max_chunk_size, text_len)

        if end >= text_len:
            final_chunk = text[start:text_len].strip()
            if final_chunk:
                chunks.append(final_chunk)
            break

        break_point = _find_break_point(text, start, end)
        chunk = text[start:break_point].strip()
        if chunk:
            chunks.append(chunk)

        start = _next_start(start, break_point, overlap)

    return chunks
