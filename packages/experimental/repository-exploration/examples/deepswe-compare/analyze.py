"""Analyze recorded model calls and official outcomes without reconstructing missing usage."""

import argparse
from collections import Counter
import csv
from datetime import datetime
import hashlib
import html
import json
import os
from pathlib import Path
import re
import statistics
import xml.etree.ElementTree as ElementTree

from read_overlap import audit_reads


def load(path):
    return json.loads(path.read_text())


def rows(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def docker_time(value):
    return datetime.fromisoformat(re.sub(r'(\.\d{6})\d+(?=Z|\+)', r'\1', value).replace('Z', '+00:00'))


def text_messages(body):
    output = []
    for message in body.get('messages', []):
        value = message.get('content')
        if isinstance(value, str):
            output.append(value)
        elif isinstance(value, list):
            output.extend(block.get('text', '') for block in value if isinstance(block, dict))
    return '\n'.join(output)


def token_usage(records, kind):
    total = dict(requests=0, missingUsageRequests=0, promptTokens=0, cacheReadTokens=0,
        uncachedInputTokens=0, outputTokens=0, reasoningTokens=0, totalTokens=0, missingCacheDetailRequests=0)
    for item in records:
        if item['kind'] != kind:
            continue
        total['requests'] += 1
        usage = item.get('usage')
        if not isinstance(usage, dict):
            total['missingUsageRequests'] += 1
            continue
        input_key = 'prompt_tokens' if kind == 'main' else 'input_tokens'
        output_key = 'completion_tokens' if kind == 'main' else 'output_tokens'
        if not isinstance(usage.get(input_key), int) or not isinstance(usage.get(output_key), int):
            total['missingUsageRequests'] += 1
            continue
        prompt = usage[input_key]
        output = usage[output_key]
        details = usage.get('prompt_tokens_details' if kind == 'main' else 'input_tokens_details') or {}
        cached = details.get('cached_tokens', usage.get('prompt_cache_hit_tokens'))
        total['promptTokens'] += prompt
        total['outputTokens'] += output
        total['totalTokens'] += usage.get('total_tokens', prompt + output)
        if isinstance(cached, int):
            total['cacheReadTokens'] += cached
            total['uncachedInputTokens'] += prompt - cached
        else:
            total['missingCacheDetailRequests'] += 1
        total['reasoningTokens'] += (usage.get('completion_tokens_details' if kind == 'main' else 'output_tokens_details') or {}).get('reasoning_tokens', 0)
    total['usageComplete'] = total['missingUsageRequests'] == 0
    return total


def latency_summary(records):
    result = {}
    for kind in ('main', 'jev'):
        values = sorted(record['elapsedMs'] for record in records if record['kind'] == kind and record['httpStatus'] == 200)
        first = sorted(record['firstTokenMs'] for record in records if record['kind'] == kind and record.get('firstTokenMs') is not None)
        result[kind] = {'successfulRequests': len(values), 'p50Ms': statistics.median(values) if values else None,
            'p95Ms': values[min(len(values)-1, int((len(values)-1)*0.95))] if values else None,
            'firstTokenP50Ms': statistics.median(first) if first else None,
            'firstTokenP95Ms': first[min(len(first)-1, int((len(first)-1)*0.95))] if first else None}
    return result


def failed_tests(run):
    output = []
    for path in sorted((run / 'official/verifier/reports').glob('*.xml')):
        for case in ElementTree.parse(path).iter('testcase'):
            failure = case.find('failure')
            if failure is None:
                failure = case.find('error')
            if failure is not None:
                output.append({'report': path.name, 'name': case.get('name'), 'class': case.get('classname'),
                    'message': failure.get('message'), 'details': failure.text})
    return output


def source_fragments(state):
    fragments = []
    for profile in state.get('repository_profile', []):
        fragments.append((profile['path'], profile.get('startLine', 1), profile.get('endLine', 0), bool(profile.get('complete'))))
    stage = state.get('stage')
    if stage == 'handoff':
        for block in state.get('evidence', []):
            fragments.append((block['path'], block['startLine'], block['endLine'], True))
    if stage == 'relations':
        for relation in state.get('relations', []):
            block = relation['source_evidence']
            fragments.append((block['path'], block['startLine'], block['endLine'], True))
    if stage == 'files':
        for item in state.get('files', []):
            length = len(item.get('preview_source', '').splitlines())
            fragments.append((item['path'], 1, length, bool(item.get('preview_complete_file'))))
            for declaration in item.get('outline', []):
                fragments.append((item['path'], declaration['line'], declaration['line'], False))
            relation = item.get('incoming_relation')
            if relation:
                block = relation['source_evidence']
                fragments.append((block['path'], block['startLine'], block['endLine'], True))
    return fragments


def completed_choice(body, raw_path):
    try:
        response = load(raw_path)
    except (ValueError, OSError):
        return False
    expected = {question['name']: {option['value'] for option in question['choices']} for question in body['questions']}
    return any(answer.get('type') == 'choice' and answer.get('choice') in expected.get(answer.get('name'), set())
        for answer in response.get('answers', []))


def session_records(run):
    output = []
    for directory in sorted({path.parent for path in (run / 'home').rglob('session.v*.jsonl')}):
        paths = list(directory.glob('session.v*.jsonl'))
        selected = max(paths, key=lambda path: int(re.search(r'\.v(\d+)\.', path.name).group(1)))
        output.extend(rows(selected))
    return output


def parse_arguments(value):
    if isinstance(value, dict):
        return value
    try:
        return json.loads(value)
    except (ValueError, TypeError):
        return {'raw': value}


def is_edit(name, arguments):
    if name.lower() in ('edit', 'write', 'apply_patch', 'file_write', 'file_edit'):
        return True
    return name.lower() == 'bash' and bool(re.search(r'write_text\(|write_bytes\(|sed\s+-i|perl\s+-i|cat\s*>|open\([^\n]*[\'\"]w', arguments.get('command', '')))


def completed_normally(result, finals):
    """Recognize the CLI completion marker after checking the deadline and launcher exit."""
    return (not result['timedOut'] and result['launcherExitCode'] == 0 and bool(finals)
        and (finals[-1].get('reason') or {}).get('kind') == 'completed')


def case(root, item):
    folder = root / item['id']
    run = folder / 'run'
    result_path = run / 'result.json'
    if not result_path.exists():
        return None
    result = load(result_path)
    state = result['containerState']
    execution_seconds = (docker_time(state['FinishedAt']) - docker_time(state['StartedAt'])).total_seconds()
    result['containerExecutionSeconds'] = execution_seconds
    result['launcherOverheadSeconds'] = result['elapsedSeconds'] - execution_seconds
    result['deadlineOverrunSeconds'] = max(0, execution_seconds - load(root / 'manifest.json')['timeoutSecondsPerArmIncludingExploration'])
    proxy_records = []
    request_rows = []
    native_rows = []
    confirmed = set()
    confirmed_full = set()
    first_main = None
    first_successful_main = None
    observed_models = set()
    missing_settlements = []
    forwarded_main_requests = []
    for directory in sorted((root / 'proxy').glob('*/' + item['id'])):
        for request_path in directory.glob('*.request.json'):
            if not re.fullmatch(r'\d+\.request\.json', request_path.name):
                continue
            sent = load(request_path)
            if sent.get('model') == 'deepseek-v4-flash':
                forwarded_main_requests.append({'file': str(request_path.relative_to(root)),
                    'fields': {field: sent[field] for field in ('max_tokens', 'max_completion_tokens', 'max_output_tokens') if field in sent}})
            if not request_path.with_name(request_path.name.replace('.request.json', '.metrics.json')).exists():
                missing_settlements.append(str(request_path.relative_to(root)))
        for metrics_path in sorted(directory.glob('*.metrics.json')):
            record = load(metrics_path)
            proxy_records.append(record)
            body = load(directory / record['requestFile'])
            if record['kind'] == 'main':
                record['forwardedOutputCaps'] = {field: body[field] for field in ('max_tokens', 'max_completion_tokens', 'max_output_tokens') if field in body}
                if first_main is None or record['startedAtEpochMs'] < first_main[0]['startedAtEpochMs']:
                    first_main = (record, body, directory)
                if record['httpStatus'] == 200 and record.get('firstTokenMs') is not None:
                    if first_successful_main is None or record['startedAtEpochMs'] < first_successful_main[0]['startedAtEpochMs']:
                        first_successful_main = (record, body, directory)
                observed_models.update(record['actualModels'])
            else:
                state = json.loads(body['input'])
                valid = record['httpStatus'] == 200 and completed_choice(body, directory / record['rawFile'])
                if valid:
                    for path, start, end, full in source_fragments(state):
                        for line in range(start, end + 1):
                            confirmed.add((path, line))
                            if full:
                                confirmed_full.add((path, line))
                key = {'directories': 'directories', 'files': 'files', 'handoff': 'evidence', 'relations': 'relations'}.get(state.get('stage'), 'files')
                native_rows.append({'requestId': record['id'], 'stage': state.get('stage'),
                    'objects': [obj.get('path') for obj in state.get(key, [])], 'questions': len(body['questions']),
                    'requestBytes': record['requestBytes'], 'inputTokens': (record.get('usage') or {}).get('input_tokens'),
                    'elapsedMs': record['elapsedMs'], 'httpStatus': record['httpStatus'], 'validChoiceResponse': valid,
                    'choices': [{'name': answer.get('name'), 'choice': answer.get('choice')} for answer in load(directory / record['rawFile']).get('answers', [])] if valid else [],
                    'error': record['error'], 'stateBytesByField': {key: len(json.dumps(value, ensure_ascii=False).encode()) for key, value in state.items()},
                    'rawRequest': os.path.relpath(directory / record['requestFile'], run),
                    'rawResponse': os.path.relpath(directory / record['rawFile'], run)})
            request_rows.append({**{key: record.get(key) for key in ('id', 'kind', 'requestedModel', 'httpStatus', 'headersMs', 'firstTokenMs', 'firstContentMs',
                'firstReasoningMs', 'elapsedMs', 'requestBytes', 'responseBytes', 'done', 'error')}, 'usage': record.get('usage')})
    session = session_records(run)
    event_counts = Counter(record['type'] for record in session)
    compaction_intervals = []
    compaction_start = None
    for event in session:
        if event['type'] == 'compaction/start':
            compaction_start = event['time']
        elif event['type'] == 'compaction/end' and compaction_start is not None:
            compaction_intervals.append((compaction_start, event['time']))
            compaction_start = None
    if compaction_start is not None:
        compaction_intervals.append((compaction_start, result['startedAtEpochMs'] + result['elapsedSeconds'] * 1000))
    for record, request_row in zip(proxy_records, request_rows):
        if record['kind'] == 'main':
            record['phase'] = 'compaction' if any(start <= record['startedAtEpochMs'] <= end for start, end in compaction_intervals) else 'agent'
            request_row['phase'] = record['phase']
    output_budget_proof = {'requests': len(forwarded_main_requests),
        'allForwardedOutputCapsAbsent': all(not request['fields'] for request in forwarded_main_requests),
        'forwardedRequests': forwarded_main_requests,
        'removedIncomingCaps': [{'id': record['id'], 'phase': record['phase'], 'fields': record['removedOutputCaps']}
            for record in proxy_records if record['kind'] == 'main' and record.get('removedOutputCaps')]}
    if load(root / 'manifest.json').get('outputCapPolicy') and not output_budget_proof['allForwardedOutputCapsAbsent']:
        raise RuntimeError('Time-only experiment forwarded an output token cap')
    write_json(run / 'output-budget-proof.json', output_budget_proof)
    tools = []
    for record in session:
        if record['type'] != 'tool/call':
            continue
        data = record['data']
        arguments = parse_arguments(data.get('arguments'))
        tools.append({'seq': record.get('seq'), 'time': record.get('time'), 'turn': data.get('turn'), 'step': data.get('step'),
            'name': data['name'], 'arguments': arguments, 'editHeuristic': is_edit(data['name'], arguments)})
    tool_counts = Counter(tool['name'] for tool in tools)
    cli_events = rows(run / 'events.jsonl')
    finals = [event for event in cli_events if event.get('type') == 'final']
    audits = sorted((run / 'audit').glob('*/result.json'))
    exploration = load(audits[0]) if len(audits) == 1 else None
    audit_directory = audits[0].parent if exploration else None
    context = (audit_directory / 'main-agent-context.md').read_text() if audit_directory else ''
    proof_request = first_successful_main or first_main
    proof = {'prepared': bool(context), 'gatewayReceivedExactContext': bool(context) and proof_request is not None and context in text_messages(proof_request[1]),
        'mainModelGeneratedToken': first_successful_main is not None, 'contextBytes': len(context.encode()),
        'contextSha256': hashlib.sha256(context.encode()).hexdigest() if context else None,
        'requestId': proof_request[0]['id'] if proof_request else None,
        'httpStatus': proof_request[0]['httpStatus'] if proof_request else None,
        'actualResponseModels': proof_request[0]['actualModels'] if proof_request else [],
        'requestFile': os.path.relpath(proof_request[2] / proof_request[0]['requestFile'], run) if proof_request else None}
    proof['delivered'] = proof['gatewayReceivedExactContext'] and proof['mainModelGeneratedToken'] and proof['httpStatus'] == 200
    write_json(run / 'delivery-proof.json', proof)
    live = [event for path in (root / 'proxy').glob('*/live-events.jsonl') for event in rows(path)
        if event.get('run') == item['id'] and event.get('type') == 'first_token']
    first_event = min(live, key=lambda event: event['receivedAtMonotonicNs']) if live else None
    end_to_end = (first_event['receivedAtMonotonicNs'] - result['startedAtMonotonicNs']) / 1000000 if first_event else None
    main_usage = token_usage(proxy_records, 'main')
    compaction_usage = token_usage([record for record in proxy_records if record.get('phase') == 'compaction'], 'main')
    agent_usage = token_usage([record for record in proxy_records if record.get('phase') == 'agent'], 'main')
    jev_usage = token_usage(proxy_records, 'jev')
    if any(model.lower().find('flash') < 0 for model in observed_models):
        raise RuntimeError('Unexpected execution model response ' + repr(observed_models))
    native_choices = Counter()
    journal = rows(audit_directory / 'trajectory.jsonl') if audit_directory else []
    for record in journal:
        if record['kind'] == 'selection':
            data = record['data']
            native_choices[(data['stage'], (data.get('answer') or {}).get('choice', 'unresolved'))] += 1
    failures = [record['data'].get('error') for record in session if record['type'] == 'compaction/end' and record['data'].get('error')]
    data = {**result, 'mainUsage': main_usage, 'jevUsage': jev_usage, 'agentUsage': agent_usage,
        'compactionUsage': compaction_usage,
        'phaseClassification': 'Requests are classified by their start time within Session compaction start/end intervals.',
        'outputBudgetProof': output_budget_proof,
        'requestLatency': latency_summary(proxy_records), 'officialFailedTests': failed_tests(run),
        'actualResponseModels': sorted(observed_models), 'endToEndFirstTokenMs': end_to_end,
        'firstRequestTokenMs': first_main[0]['firstTokenMs'] if first_main else None,
        'firstRequestContentMs': first_main[0]['firstContentMs'] if first_main else None,
        'deliveryProof': proof, 'exploration': exploration,
        'confirmedSourceLines': len(confirmed), 'confirmedFullSourceLines': len(confirmed_full),
        'confirmedSourceFiles': len({path for path, _line in confirmed}), 'nativeChoices': [{'stage': key[0], 'choice': key[1], 'count': value} for key, value in native_choices.items()],
        'toolCounts': dict(tool_counts), 'toolCalls': tools, 'compactionRequests': event_counts['compaction/start'],
        'compactionErrors': failures, 'assistantAttempts': event_counts['assistant/attempt'],
        'firstEditStepHeuristic': next((tool['step'] for tool in tools if tool['editHeuristic']), None),
        'actorFinishReason': (finals[-1].get('reason') or {}).get('kind') if finals else None,
        'naturalCompletion': completed_normally(result, finals),
        'missingGatewaySettlements': missing_settlements,
        'observedUsageComplete': main_usage['usageComplete'] and jev_usage['usageComplete'] and not missing_settlements
            and not any((event.get('reason') or {}).get('error', {}).get('code') == 'TRANSPORT' for event in finals),
        'apiRequests': request_rows, 'nativeRequests': native_rows}
    read_audit = audit_reads(session, exploration, context, folder / 'workspace', load(root / 'manifest.json')['tasks'][item['task']]['baseCommit'])
    data['readAudit'] = read_audit
    write_json(run / 'read-overlap.json', read_audit)
    write_json(run / 'analysis.json', data)
    return data, journal, context


def write_case_view(root, data, journal, context):
    run = root / data['id'] / 'run'
    grade = data['officialGrade'].get('reward', {})
    lines = ['# ' + data['id'], '', '这是已记录事件的回放视图。Jev 输出为 Choice，文中没有为它补写自然语言理由。', '',
        f"官方新增测试通过 {grade.get('f2p_passed')}/{grade.get('f2p_total')}，回归测试通过 {grade.get('p2p_passed')}/{grade.get('p2p_total')}。",
        f"运行耗时 {data['elapsedSeconds']:.2f} 秒，超时标记为 {data['timedOut']}，结束原因为 {data['actorFinishReason']}。", '',
        '[实际交付证明](delivery-proof.json) · [完整分析](analysis.json) · [主模型事件](events.jsonl) · [提交补丁](submission.patch)', '',
        '## 用量与首 token', '', '| 项目 | 已观测值 |', '| --- | --- |']
    for label, value in [('Flash 非缓存输入', data['mainUsage']['uncachedInputTokens']), ('Flash 缓存读取', data['mainUsage']['cacheReadTokens']),
        ('Flash 输出，包含 reasoning', data['mainUsage']['outputTokens']), ('Jev 输入', data['jevUsage']['promptTokens']),
        ('端到端首生成 token 毫秒', data['endToEndFirstTokenMs']), ('单次首次 Flash 请求首 token 毫秒', data['firstRequestTokenMs']),
        ('所有已发请求的 usage 均已观测', data['observedUsageComplete'])]:
        lines.append(f'| {label} | {value} |')
    lines += ['', '缺失 usage 的请求保留为未知，累计值是已观测下限。Jev 为非流式服务，不把响应头时延当作首 token。', '', '## Jev 请求', '',
        '| 请求 | 阶段 | 对象 | 输入 token | 耗时毫秒 | 实际 Choice |', '| --- | --- | --- | --- | --- | --- |']
    for request in data['nativeRequests']:
        lines.append(f"| {request['requestId']} | {request['stage']} | {', '.join(request['objects'])} | {request['inputTokens']} | {request['elapsedMs']:.2f} | {', '.join(str(answer['choice']) for answer in request['choices']) or '无有效回答'} |")
    lines += ['', '## 主 agent 工具轨迹', '', '| 步骤 | 工具 | 实际参数节选 |', '| --- | --- | --- |']
    for tool in data['toolCalls']:
        arguments = json.dumps(tool['arguments'], ensure_ascii=False).replace('|', '\\|').replace('\n', ' ')[:600]
        lines.append(f"| {tool['step']} | {tool['name']} | `{arguments}` |")
    (run / 'trajectory.zh.md').write_text('\n'.join(lines) + '\n')
    payload = json.dumps({'summary': {key: data[key] for key in ('id', 'mainUsage', 'jevUsage', 'deliveryProof', 'confirmedFullSourceLines', 'nativeChoices')},
        'journal': journal, 'context': context}, ensure_ascii=False).replace('<', '\\u003c')
    page = '''<!doctype html><meta charset="utf-8"><title>Repository exploration trace</title>
<style>body{font:15px system-ui;margin:24px;background:#f6f7f9;color:#172033}h1{font-size:24px}button,select{font:inherit;padding:7px;margin:4px}main{display:grid;grid-template-columns:310px 1fr;gap:18px}nav{max-height:78vh;overflow:auto}pre{background:white;padding:16px;white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid #d8dde7;border-radius:8px}.row{display:block;text-align:left;width:96%;border:1px solid #d8dde7;background:white;border-radius:6px}.chosen{border-color:#2563eb}#detail{max-height:78vh;overflow:auto}</style>
<h1 id="title"></h1><button id="summary">Metrics and delivery proof</button><button id="handoff">Exact main context</button>
<select id="filter"><option value="all">All events</option><option>request</option><option>response</option><option>selection</option><option>observation</option><option>queue</option><option>finish</option></select>
<main><nav id="events"></nav><pre id="detail"></pre></main><script id="data" type="application/json">PAYLOAD</script>
<script>const data=JSON.parse(document.getElementById('data').textContent);const detail=document.getElementById('detail');document.getElementById('title').textContent=data.summary.id;function show(value){detail.textContent=typeof value==='string'?value:JSON.stringify(value,null,2)}function render(){const box=document.getElementById('events');box.replaceChildren();const filter=document.getElementById('filter').value;for(const event of data.journal){if(filter!=='all'&&filter!==event.kind)continue;const row=document.createElement('button');row.className='row';row.textContent=event.sequence+' '+event.kind+' '+(event.data.stage||event.data.path||event.data.operation||'');row.onclick=()=>show(event);box.append(row)}}document.getElementById('summary').onclick=()=>show(data.summary);document.getElementById('handoff').onclick=()=>show(data.context);document.getElementById('filter').onchange=render;render();show(data.summary)</script>'''.replace('PAYLOAD', payload)
    (run / 'trace-view.html').write_text(page)


def summarize(root, results, partial):
    manifest = load(root / 'manifest.json')
    repetitions = manifest['repeats']
    task_count = len(manifest['tasks'])
    fields = ['id', 'task', 'arm', 'repetition', 'passed', 'f2pPassed', 'f2pTotal', 'p2pPassed', 'p2pTotal', 'timedOut', 'actorFinishReason', 'naturalCompletion',
        'elapsedSeconds', 'containerExecutionSeconds', 'launcherOverheadSeconds', 'deadlineOverrunSeconds',
        'endToEndFirstTokenMs', 'firstRequestTokenMs', 'mainRequests', 'uncachedInputTokens', 'cacheReadTokens', 'outputTokens',
        'reasoningTokens', 'jevRequests', 'jevInputTokens', 'confirmedFullSourceLines', 'sourceBodyFiles', 'sourceBodyLines', 'locationRanges',
        'mainContextBytes', 'delivered', 'allForwardedOutputCapsAbsent', 'verifiedReadLines', 'sourceOverlapLines', 'mainRepeatedLines', 'compactionRequests', 'compactionErrors', 'firstEditStepHeuristic', 'observedUsageComplete']
    with (root / 'comparison.csv').open('w', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        for data in results:
            reward = data['officialGrade'].get('reward', {})
            stats = (data['exploration'] or {}).get('stats', {})
            writer.writerow({**{key: data[key] for key in ('id', 'task', 'arm', 'repetition', 'timedOut', 'actorFinishReason', 'naturalCompletion', 'elapsedSeconds',
                'containerExecutionSeconds', 'launcherOverheadSeconds', 'deadlineOverrunSeconds',
                'endToEndFirstTokenMs', 'firstRequestTokenMs', 'confirmedFullSourceLines', 'compactionRequests', 'firstEditStepHeuristic', 'observedUsageComplete')},
                'passed': data['officialGrade'].get('passed'), 'f2pPassed': reward.get('f2p_passed'), 'f2pTotal': reward.get('f2p_total'),
                'p2pPassed': reward.get('p2p_passed'), 'p2pTotal': reward.get('p2p_total'), 'mainRequests': data['mainUsage']['requests'],
                'uncachedInputTokens': data['mainUsage']['uncachedInputTokens'], 'cacheReadTokens': data['mainUsage']['cacheReadTokens'],
                'outputTokens': data['mainUsage']['outputTokens'], 'reasoningTokens': data['mainUsage']['reasoningTokens'],
                'jevRequests': data['jevUsage']['requests'], 'jevInputTokens': data['jevUsage']['promptTokens'],
                'sourceBodyFiles': stats.get('selectedFiles', 0), 'sourceBodyLines': stats.get('selectedLines', 0),
                'locationRanges': stats.get('locatedRanges', 0), 'mainContextBytes': stats.get('handoffBytes', 0),
                'allForwardedOutputCapsAbsent': data['outputBudgetProof']['allForwardedOutputCapsAbsent'],
                'verifiedReadLines': data['readAudit']['verifiedReadLines'], 'sourceOverlapLines': data['readAudit']['sourceOverlapLines'],
                'mainRepeatedLines': data['readAudit']['mainRepeatedLines'], 'delivered': data['deliveryProof']['delivered'], 'compactionErrors': len(data['compactionErrors'])})
    report = ['# Jev 代码探索与 Flash 对照', '', '状态为进行中。' if partial else '全部预定运行和官方评分已完成。', '',
        f'执行与压缩摘要均使用 Casdao `deepseek-v4-flash`，决策模型为 `aiXdecision-261115`。主 agent 从同一原始需求启动，Jev 组先执行独立探索。每题每组 {repetitions} 次，总时限均包含探索阶段。', '',
        '## 逐次结果', '', '| 题目 | 组别 | 重复 | 新增通过 | 回归通过 | 补丁通过 | 自然结束 | 容器秒 | 编排秒 | 超时 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |']
    if manifest.get('outputCapPolicy'):
        report.insert(4, '运行总时限为 ' + str(manifest['timeoutSecondsPerArmIncludingExploration']) + ' 秒。实际转发的执行与压缩请求省略输出 token 预算字段，每次运行的 output-budget-proof.json 逐项列出原始请求文件。')
    for data in results:
        reward = data['officialGrade'].get('reward', {})
        report.append(f"| {data['task']} | {data['arm']} | {data['repetition']} | {reward.get('f2p_passed')}/{reward.get('f2p_total')} | {reward.get('p2p_passed')}/{reward.get('p2p_total')} | {data['officialGrade'].get('passed')} | {data['naturalCompletion']} | {data['containerExecutionSeconds']:.1f} | {data['elapsedSeconds']:.1f} | {data['timedOut']} |")
    report += ['', '## 已观测用量', '', '包含执行、压缩摘要和失败请求。reasoning 已包含在输出中。缓存输入、非缓存输入和 Jev 输入具有不同成本含义。未核实账户单价，因此不换算货币费用。缺失 usage 时累计值是已观测下限。', '',
        '| 组别 | 已评分运行 | 完整解决 | Flash 请求 | 非缓存输入 | 缓存读取 | 输出 | Jev 请求 | Jev 输入 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |']
    for arm in dict.fromkeys(item['arm'] for item in manifest['order']):
        selected = [data for data in results if data['arm'] == arm]
        sums = {key: sum(data['mainUsage'][key] for data in selected) for key in ('requests', 'uncachedInputTokens', 'cacheReadTokens', 'outputTokens')}
        report.append(f"| {arm} | {len(selected)} | {sum(data['officialGrade'].get('passed') is True for data in selected)} | {sums['requests']} | {sums['uncachedInputTokens']:,} | {sums['cacheReadTokens']:,} | {sums['outputTokens']:,} | {sum(data['jevUsage']['requests'] for data in selected)} | {sum(data['jevUsage']['promptTokens'] for data in selected):,} |")
    report += ['', '## 原文交接与首 token', '', '端到端首 token 使用同一父进程的单调时钟，从容器任务启动计到代理报告首个生成 token。代理分别记录 reasoning、正文和工具参数。Jev 非流式响应没有可观测 TTFT。', '',
        '| 运行 | Jev 确认收到的完整原文行 | 提供原文行 | 位置索引项 | 实际交付 | 端到端首 token 毫秒 |', '| --- | --- | --- | --- | --- | --- |']
    for data in results:
        stats = (data['exploration'] or {}).get('stats', {})
        value = data['endToEndFirstTokenMs']
        report.append(f"| {data['id']} | {data['confirmedFullSourceLines']} | {stats.get('selectedLines', 0)} | {stats.get('indexedRanges', 0)} | {data['deliveryProof']['delivered']} | {value:.1f} |" if value is not None else f"| {data['id']} | {data['confirmedFullSourceLines']} | {stats.get('selectedLines', 0)} | {stats.get('indexedRanges', 0)} | {data['deliveryProof']['delivered']} | 未观测 |")
    report += ['', '## 主 Agent 的源码展开', '', '仅统计首次可能写入之前、可静态识别且原文确实出现在工具返回中的读取。未解析命令保留在各次 read-overlap.json，以下数值是可验证子集。', '',
        '| 运行 | 确认读取行次 | 与已交接源码重叠 | 展开其他源码 | 主 Agent 自身重复读取 | 展开位置提示的独立行 |', '| --- | --- | --- | --- | --- | --- |']
    for data in results:
        audit = data['readAudit']
        report.append(f"| {data['id']} | {audit['verifiedReadLines']} | {audit['sourceOverlapLines']} | {audit['outsideHandoffReadLines']} | {audit['mainRepeatedLines']} | {audit['uniqueHintLinesExpanded']} |")
    report += ['', '## 阅读入口', '', '[机器对照表](comparison.csv) · [完整汇总](analysis.json) · [锁定配置](manifest.json) · [文件与网络隔离验收](isolation-preflight.json)', '']
    for data in results:
        report.append(f"- `{data['id']}` 的[可读轨迹]({data['id']}/run/trajectory.zh.md)、[交互回放]({data['id']}/run/trace-view.html)和[官方评分]({data['id']}/run/official)。")
    report += ['', '## 解释限制', '',
        f'这是 {task_count} 个任务、每组 {repetitions} 次的小样本。相邻重复的结果可能反向变化，不能据此证明稳定收益或非劣性。达到总时限的运行具有时间删失。当前策略没有进行 SFT、GRPO 或其他 RL 训练。', '',
        '容器执行时间来自 Docker 的开始与结束时间，编排时间还包含容器启动、停止和状态检查等待。预定时限来自 manifest.json 的 timeoutSecondsPerArmIncludingExploration 字段，停止宽限和调度可能产生超出，原始值逐项保留。开发机为共享的 8 GiB 内存宿主环境，端到端时间包含容器启动与宿主调度噪声。', '',
        '源码确认行数来自返回有效 Choice 的实际请求。词法声明和预览与完整源码分开计量。位置索引可能覆盖未提供完整原文的范围。主 agent 后续仍可能重新阅读，具体工具轨迹全部保留。', '',
        '开发期的启动失败、权限适配和大批次超时保存在相邻诊断目录，未混入这份锁定配置的对照。其用量需要单独计入开发成本。', '']
    (root / ('report.in-progress.zh.md' if partial else 'report.zh.md')).write_text('\n'.join(report))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('--partial', action='store_true')
    args = parser.parse_args()
    root = args.root.resolve()
    manifest = load(root / 'manifest.json')
    output = []
    for item in manifest['order']:
        value = case(root, item)
        if value is None:
            if args.partial:
                continue
            raise RuntimeError('Unfinished run ' + item['id'])
        data, journal, context = value
        write_case_view(root, data, journal, context)
        output.append(data)
    write_json(root / 'analysis.json', {'manifest': manifest, 'finished': len(output), 'planned': len(manifest['order']), 'results': output})
    summarize(root, output, args.partial)
    print(json.dumps({'finished': len(output), 'planned': len(manifest['order']), 'report': str(root)}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
