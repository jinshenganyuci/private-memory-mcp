"""Run Hermes' Streamable HTTP MCP handshake, discovery and one read-only lookup."""

import asyncio
import json
import logging
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

TOOL = 'search_memory'
stage = 'configuration'


class ProbeFailure(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ProbeFailure(message)


def mcp_field(value, field, wire_name):
    return getattr(value, field, getattr(value, wire_name, None))


def config():
    url = os.environ['PM_URL']
    parts = urlsplit(url)
    require(
        parts.scheme == 'https' and parts.hostname and parts.port
        and not parts.username and not parts.password and '@' not in parts.netloc
        and parts.path == '/mcp' and '?' not in url and '#' not in url and not re.search(r'\s', url),
        'use an HTTPS URL with an explicit port and /mcp path',
    )
    query = os.environ['PM_QUERY']
    require(0 < len(query) <= 100 and not re.search(r'[\x00-\x1f\x7f]', query), 'use a short synthetic query')
    expect_match = os.environ['PM_EXPECT_MATCH']
    require(expect_match in ('0', '1'), 'PM_EXPECT_MATCH must be 0 or 1')
    token = Path('/probe-token').read_text(encoding='ascii').strip()
    require(re.fullmatch(r'[A-Za-z0-9._~+/=-]{20,256}', token), 'invalid token file format')
    return url, query, expect_match == '1', token


async def probe():
    global stage
    url, query, expect_match, token = config()
    stage = 'Hermes client import'
    sys.path.insert(0, '/opt/hermes')
    from tools.mcp import connection

    # Keep Hermes' HTTP client and protocol negotiation, but constrain this
    # smoke test to the explicitly supplied URL and to direct HTTPS.
    for key in tuple(os.environ):
        if key.lower().endswith('_proxy'):
            del os.environ[key]
    build_client = connection._build_mcp_http_client

    def build_probe_client(*args, **kwargs):
        client = build_client(*args, **kwargs)
        client.follow_redirects = False
        return client

    connection._build_mcp_http_client = build_probe_client
    server = connection.MCPServerTask('private_memory_probe')
    try:
        stage = 'HTTPS handshake and tool discovery'
        await asyncio.wait_for(server.start({
            'url': url,
            'headers': {'Authorization': 'Bearer ' + token},
            'ssl_verify': '/probe-server.crt',
            'strict_redirect_headers': True,
            'skip_preflight': True,  # Skip Hermes' extra diagnostic request.
            'connect_timeout': 8.0,
            'timeout': 10.0,
            'sampling': {'enabled': False},
            'elicitation': {'enabled': False},
            'events': {'enabled': False},
        }), timeout=20.0)
        require(server.session is not None, 'no initialized Hermes session')
        remote = mcp_field(server.initialize_result, 'server_info', 'serverInfo')
        require(remote and remote.name == 'private-memory-mcp', 'unexpected server name')
        tool = next((tool for tool in server._tools if tool.name == TOOL), None)
        require(tool and tool.annotations and mcp_field(tool.annotations, 'read_only_hint', 'readOnlyHint') is True, 'read-only search_memory not discovered')
        protocol = mcp_field(server.initialize_result, 'protocol_version', 'protocolVersion')
        require(isinstance(protocol, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', protocol), 'unexpected MCP protocol version')

        stage = 'read-only search_memory'
        reply = await asyncio.wait_for(server.session.call_tool(TOOL, {'q': query, 'limit': 1}), timeout=10.0)
        require(not mcp_field(reply, 'is_error', 'isError'), 'MCP tool returned an error')
        result = mcp_field(reply, 'structured_content', 'structuredContent')
        if result is None and len(reply.content) == 1 and reply.content[0].type == 'text':
            result = json.loads(reply.content[0].text)
        require(isinstance(result, dict), 'invalid search result')
        items, total = result.get('items'), result.get('total')
        require(isinstance(items, list) and len(items) <= 1 and type(total) is int and total >= len(items), 'invalid search pagination')
        require(not expect_match or len(items) == 1, 'synthetic fixture was not found')
        summary = f'Hermes MCP {protocol}: {len(server._tools)} tools discovered, search_memory passed ({len(items)} item returned).'
    finally:
        await server.shutdown()
    return summary


def main():
    # Only these fixed status messages may reach the caller. Block library
    # output and remote error/record text, including from child processes.
    reporting = os.fdopen(os.dup(1), 'w', encoding='utf-8')
    with open(os.devnull, 'w', encoding='utf-8') as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    logging.disable(logging.CRITICAL)
    try:
        summary = asyncio.run(probe())
    except ProbeFailure as exc:
        print(f'Hermes MCP probe failed at {stage}: {exc}.', file=reporting, flush=True)
        return 1
    except Exception as exc:
        print(f'Hermes MCP probe failed at {stage} ({type(exc).__name__}).', file=reporting, flush=True)
        return 1
    print(summary, file=reporting, flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
