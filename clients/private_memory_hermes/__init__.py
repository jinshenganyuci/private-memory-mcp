"""Hermes attachment bridge for the private memory MCP."""


def register(context):
    from .bridge import DESCRIPTION, NAME, SCHEMA, handle, hint

    context.register_tool(
        name=NAME, toolset="private_memory_photos", schema=SCHEMA, handler=handle,
        description=DESCRIPTION, default_platforms=("cli", "desktop", "wechat_native", "weixin"),
    )
    context.register_hook("pre_llm_call", hint)
