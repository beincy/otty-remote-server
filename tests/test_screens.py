import json
from pathlib import Path

from otty_server import screens


def _write_jsonl(path: Path, records: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for rec in records:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def test_parse_claude_jsonl_strips_pasted_tags_and_ellipsis(tmp_path: Path):
    jsonl = tmp_path / "sess.jsonl"
    long_cmd = (
        "git -C /Users/bianhui/Documents/Code/device-deployment status --porcelain "
        "&& echo done_with_very_long_command"
    )
    _write_jsonl(
        jsonl,
        [
            {
                "type": "user",
                "message": {"content": "<command-name>/clear</command-name>"},
            },
            {
                "type": "user",
                "message": {
                    "content": (
                        '\n\n<pasted_content id="29dd">\n'
                        "帮我查询一下工作区是否干净。\n"
                        "</pasted_content id=\"29dd\">\n"
                    )
                },
            },
            {
                "type": "assistant",
                "message": {
                    "content": [
                        {"type": "tool_use", "name": "Bash", "input": {"command": long_cmd}},
                        {"type": "text", "text": "工作区不算干净：有 `7` 个未跟踪文件。"},
                    ]
                },
            },
        ],
    )

    lines = screens._parse_claude_jsonl(str(jsonl))
    joined = "\n".join(lines)
    assert "pasted_content" not in joined
    assert "❯ 帮我查询一下工作区是否干净。" in lines
    assert any(line.startswith("● Bash(") and line.endswith("…)") for line in lines)
    assert "● 工作区不算干净：有 `7` 个未跟踪文件。" in lines


def test_parse_claude_jsonl_clears_history_before_clear_command(tmp_path: Path):
    jsonl = tmp_path / "sess.jsonl"
    _write_jsonl(
        jsonl,
        [
            {"type": "user", "message": {"content": "旧问题"}},
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "旧回答"}]},
            },
            {
                "type": "user",
                "message": {"content": "<command-name>/clear</command-name>"},
            },
            {"type": "user", "message": {"content": "新问题"}},
        ],
    )

    lines = screens._parse_claude_jsonl(str(jsonl))
    joined = "\n".join(lines)
    assert "旧问题" not in joined
    assert "旧回答" not in joined
    assert "❯ 新问题" in lines


def test_load_agent_history_fallback_no_duplicate_after_clear_and_pasted_content(
    tmp_path: Path, monkeypatch
):
    session_id = "sess-123"
    project_dir = tmp_path / ".claude" / "projects" / "-tmp-demo"
    jsonl = project_dir / f"{session_id}.jsonl"
    _write_jsonl(
        jsonl,
        [
            {
                "type": "user",
                "message": {"content": "<command-name>/clear</command-name>"},
            },
            {
                "type": "user",
                "message": {
                    "content": (
                        '<pasted_content id="29dd">\n'
                        "帮我查询一下工作区是否干净。\n"
                        "附带说明\n"
                        '</pasted_content id="29dd">'
                    )
                },
            },
            {
                "type": "assistant",
                "message": {
                    "content": [
                        {
                            "type": "text",
                            "text": "已回复对讲机。工作区不算干净：有 7 个未跟踪新文件（4 个 `docs/cloud-auth/`）。",
                        }
                    ]
                },
            },
        ],
    )
    monkeypatch.setenv("HOME", str(tmp_path))

    live_lines = [
        "Claude Code v2.1.332",
        "❯ /clear",
        "❯ 帮我查询一下工作区是否干净。",
        "  附带说明",
        "● 已回复对讲机。工作区不算干净：有 7 个未跟踪新文件（4 个 docs/cloud-auth/）。",
    ]

    result = screens.load_agent_history_fallback(
        agent="Claude Code",
        session_id=session_id,
        cwd="/tmp/demo",
        live_lines=live_lines,
    )
    assert result == []


def test_load_agent_history_fallback_keeps_only_earlier_turns(
    tmp_path: Path, monkeypatch
):
    session_id = "sess-multi"
    project_dir = tmp_path / ".claude" / "projects" / "-tmp-demo"
    jsonl = project_dir / f"{session_id}.jsonl"
    _write_jsonl(
        jsonl,
        [
            {"type": "user", "message": {"content": "第一轮：检查构建状态"}},
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "第一轮回答：构建通过。"}]},
            },
            {
                "type": "user",
                "message": {
                    "content": '<pasted_content id="aa11">\n第二轮：查看 git status\n</pasted_content id="aa11">'
                },
            },
            {
                "type": "assistant",
                "message": {
                    "content": [{"type": "text", "text": "第二轮回答：工作区干净。"}]
                },
            },
        ],
    )
    monkeypatch.setenv("HOME", str(tmp_path))

    live_lines = [
        "❯ 第二轮：查看 git status",
        "● 第二轮回答：工作区干净。",
    ]

    result = screens.load_agent_history_fallback(
        agent="Claude Code",
        session_id=session_id,
        cwd="/tmp/demo",
        live_lines=live_lines,
    )
    joined = "\n".join(result)
    assert "第一轮：检查构建状态" in joined
    assert "第一轮回答：构建通过。" in joined
    assert "第二轮：查看 git status" not in joined
    assert "第二轮回答：工作区干净。" not in joined
    assert "以上为历史会话记录" in joined


def test_find_claude_jsonl_does_not_fallback_when_session_id_missing_file(
    tmp_path: Path, monkeypatch
):
    project_dir = tmp_path / ".claude" / "projects" / "-tmp-demo"
    _write_jsonl(project_dir / "other-session.jsonl", [])
    monkeypatch.setenv("HOME", str(tmp_path))

    assert screens._find_claude_jsonl("brand-new-session", "/tmp/demo") is None
    assert screens._find_claude_jsonl("", "/tmp/demo") == str(
        project_dir / "other-session.jsonl"
    )
