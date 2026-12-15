"""Conservative source-read accounting from actual tool results before the first possible edit."""

import json
import posixpath
import re
import shlex
import subprocess


def repository_path(value, cwd='/app'):
    absolute = posixpath.normpath(posixpath.join(cwd, value))
    return absolute[5:] if absolute.startswith('/app/') else None


def shell_reads(command, cwd='/app'):
    """Recognize literal sed/cat/head ranges, rejecting filtered and dynamic shell input."""
    if '<<' in command or '$' in command or '`' in command:
        return []
    parts = re.split(r'(&&|\|\||[;|\n])', command)
    found = []
    for index in range(0, len(parts), 2):
        try:
            words = shlex.split(parts[index])
        except ValueError:
            continue
        if not words:
            continue
        if words[0] == 'cd' and len(words) == 2:
            cwd = posixpath.normpath(posixpath.join(cwd, words[1]))
            continue
        start, end, paths = 1, None, []
        if words[0] == 'sed' and len(words) >= 4 and words[1] == '-n':
            expression = 3 if words[2] == '-e' else 2
            match = re.fullmatch(r'(\d+)(?:,(\d+))?p', words[expression])
            if not match or len(words) <= expression + 1:
                continue
            start, end = int(match[1]), int(match[2] or match[1])
            paths = [words[expression + 1]]
        elif words[0] == 'cat':
            paths = [word for word in words[1:] if not word.startswith('-')]
            if any(word in ('>', '2>', '<') for word in paths):
                paths = paths[:paths.index(next(word for word in paths if word in ('>', '2>', '<')))]
        elif words[0] == 'head':
            count = next((int(word.lstrip('-n')) for word in words[1:] if re.fullmatch(r'-(?:n)?\d+|\d+', word)), 10)
            paths = [word for word in words[1:] if not word.startswith('-') and not word.isdigit()]
            end = count
        else:
            continue
        if index + 1 < len(parts) and parts[index + 1] == '|':
            try:
                filtered = shlex.split(parts[index + 2])
            except ValueError:
                continue
            if not filtered or filtered[0] != 'head' or (index + 3 < len(parts) and parts[index + 3] == '|'):
                continue
            count = next((int(word.lstrip('-n')) for word in filtered[1:] if re.fullmatch(r'-(?:n)?\d+|\d+', word)), 10)
            end = min(end, start + count - 1) if end is not None else start + count - 1
        for value in paths:
            path = repository_path(value, cwd)
            if path and not re.search(r'[*?{}]', path):
                found.append((path, start, end))
    return found


def possible_edit(name, arguments):
    if name in ('edit', 'write', 'apply_patch', 'file_write', 'file_edit'):
        return True
    return name == 'bash' and bool(re.search(
        r'write_text\(|write_bytes\(|sed\s+-i|perl\s+-i|cat\s*>|open\([^\n]*[\'\"]w', arguments.get('command', '')))


def audit_reads(session, exploration, context, workspace, base_commit):
    """Count only original lines confirmed in tool output before the first possible write."""
    calls = []
    results = {}
    for event in session:
        data = event.get('data') or {}
        if event['type'] == 'tool/call':
            arguments = data.get('arguments', {})
            if isinstance(arguments, str):
                try:
                    arguments = json.loads(arguments)
                except ValueError:
                    arguments = {}
            calls.append({**data, 'arguments': arguments, 'seq': event.get('seq')})
        elif event['type'] == 'tool/result':
            message = data.get('message') or {}
            results[message.get('toolCallId')] = message
    boundary = next((call['seq'] for call in calls if possible_edit(call['name'], call['arguments'])), None)
    delivered = {(block['path'], line) for block in (exploration or {}).get('selected', [])
        for line in range(block['startLine'], block['endLine'] + 1)}
    hints = {(match[1], line) for match in re.finditer(r'^- ([^\n:]+):(\d+)-(\d+)', context, re.M)
        for line in range(int(match[2]), int(match[3]) + 1)}
    cache = {}
    seen = set()
    verified = []
    unverified = []
    total_lines = overlap_lines = main_repeated = 0
    for call in calls:
        if boundary is not None and call['seq'] >= boundary:
            continue
        arguments = call['arguments']
        message = results.get(call.get('callId'), {})
        text = '\n'.join(block.get('text', '') for block in message.get('content', []) if isinstance(block, dict))
        if call['name'] == 'read':
            path = repository_path(arguments.get('file_path', ''), arguments.get('workdir', '/app'))
            requested = [(path, int(arguments.get('offset', 1)), None)] if path else []
        elif call['name'] == 'bash':
            requested = shell_reads(arguments.get('command', ''), arguments.get('workdir', '/app'))
        else:
            continue
        if not requested:
            if re.search(r'\bread_text\(|\bread\(|\b(?:sed|cat|head|tail)\b', arguments.get('command', '')):
                unverified.append({'seq': call['seq'], 'step': call.get('step'), 'reason': 'unsupported_command', 'arguments': arguments})
            continue
        for path, start, end in requested:
            if path not in cache:
                source = subprocess.run(['git', '-C', str(workspace), 'show', base_commit + ':' + path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                cache[path] = source.stdout.decode('utf8', errors='replace').splitlines() if source.returncode == 0 else None
            source = cache[path]
            numbers = set()
            if source is not None and not message.get('isError'):
                if call['name'] == 'read':
                    numbers = {int(match[1]) for match in re.finditer(r'^(\d+): ?(.*)$', text, re.M)
                        if 1 <= int(match[1]) <= len(source) and source[int(match[1]) - 1] == match[2]}
                else:
                    end = min(end if end is not None else len(source), len(source))
                    expected = '\n'.join(source[start - 1:end])
                    if expected.strip() and expected in text:
                        numbers = set(range(start, end + 1))
            if not numbers:
                unverified.append({'seq': call['seq'], 'step': call.get('step'), 'path': path, 'startLine': start, 'endLine': end,
                    'reason': 'original_range_not_confirmed_in_result'})
                continue
            observed = {(path, number) for number in numbers}
            overlap = observed & delivered
            repeated = observed & seen
            verified.append({'seq': call['seq'], 'step': call.get('step'), 'name': call['name'], 'path': path,
                'firstLine': min(numbers), 'lastLine': max(numbers), 'confirmedLines': len(numbers),
                'overlapWithHandoffLines': len(overlap), 'outsideHandoffLines': len(observed - delivered),
                'overlapWithLocationHints': len(observed & hints), 'repeatedFromEarlierMainReads': len(repeated)})
            total_lines += len(observed)
            overlap_lines += len(overlap)
            main_repeated += len(repeated)
            seen |= observed
    return {'scope': 'Original source confirmed in literal read/sed/cat/head output before the first possible write; other commands remain unmeasured.',
        'firstPossibleEditSeq': boundary, 'verifiedReadRanges': len(verified), 'verifiedReadLines': total_lines,
        'uniqueReadLines': len(seen), 'handoffSourceLines': len(delivered), 'sourceOverlapLines': overlap_lines,
        'uniqueSourceOverlapLines': len(seen & delivered), 'outsideHandoffReadLines': total_lines - overlap_lines,
        'mainRepeatedLines': main_repeated, 'uniqueHintLinesExpanded': len(seen & hints),
        'unverifiedOperations': len(unverified), 'reads': verified, 'unverified': unverified}
