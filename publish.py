"""Export the shared Parser snapshot from bibliographic metadata."""
import argparse
import gzip
import json
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from shutil import copy2, which
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from collect import DATA, MODES, SOURCES, collect, manifests, replay
from graph import INPUT, ROOT, STOP, canonical, compact, coordinates, detail, export_rdf, publication_date, topic_assignment, verified_versions
from ingest import frozen, key, norm

PUBLIC_SOURCES = set(SOURCES) | {'OpenAlex B0'}
ASSETS = (
    'app.js', 'style.css', 'themes.css', 'motion.js', 'motion.js.LEGAL.txt',
    'signal.js', 'public-refresh.js', 'manrope.ttf', 'prism.webp', 'research-glass.webp',
    'chrome-orbit.webp', 'chrome-ribbon.webp', 'chrome-heart.webp',
)


def public_url(value):
    if not value:
        return ''
    try:
        url = urlsplit(value)
        if url.scheme == 'https' and url.hostname and not url.username and not url.password:
            return url._replace(query='', fragment='').geturl()
    except ValueError:
        pass
    return ''


def write_bundle(path, data):
    with path.open('wb') as target:
        with gzip.GzipFile(filename='', fileobj=target, mode='wb', compresslevel=5, mtime=0) as archive:
            archive.write(json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode())


def prepare(records):
    vocabulary = defaultdict(list)
    title_words = {}
    neighbors = {}
    for identifier, item in records.items():
        item['published'] = publication_date(item)
        item['group'], item['group_basis'] = topic_assignment(item)
        item['x'], item['y'] = coordinates(item)
        words = set(norm(item['title']).split()) - STOP
        title_words[identifier] = words
        for word in words:
            vocabulary[item['group'], word].append(identifier)
        for target in {edge['target'] for edge in item['relations'].values()
                       if edge['clazz'] not in {'Publication', 'Version'}}:
            entry = neighbors.setdefault(target, {'total': 0, 'ids': []})
            entry['total'] += 1
            if len(entry['ids']) < 12:
                entry['ids'].append(identifier)
        item['observations'] = [
            {field: public_url(row.get(field)) if field in ('url', 'landing', 'full_text') else row[field]
             for field in ('source', 'sid', 'url', 'landing', 'full_text') if field in row}
            for row in item['observations']
        ]
        for edge in item['relations'].values():
            edge['evidence'] = [
                dict(source=row['source'], sid=row['sid'], url=public_url(row['url']))
                for row in edge['evidence']
            ]
    return vocabulary, title_words, neighbors


def related_titles(identifier, item, vocabulary, title_words, records):
    words = title_words[identifier]
    if len(words) < 3:
        return []
    overlaps = Counter(other for word in words for other in vocabulary[item['group'], word])
    matches = []
    for other, shared in overlaps.items():
        if other != identifier:
            score = shared / (len(words) + len(title_words[other]) - shared)
            if score >= .43:
                matches.append((score, other))
    return [dict(id=other, title=records[other]['title'], score=round(score, 2))
            for score, other in sorted(matches, reverse=True)[:5]]


def export_graph(output, records):
    with TemporaryDirectory() as working:
        graph = Path(working) / 'graph.nt.gz'
        export_rdf(graph, records, [])
        if graph.stat().st_size <= 16_000_000:
            copy2(graph, output / graph.name)
            return []
        parts = []
        with graph.open('rb') as handle:
            while chunk := handle.read(16_000_000):
                name = f'graph-part-{len(parts)+1:02}.bin'
                (output / name).write_bytes(chunk)
                parts.append(name)
        return parts


def export_languages(output, source, catalog):
    """Recognize unlabeled titles locally when the macOS SDK is available."""
    saved = source / 'languages.bin'
    if saved.is_file():
        copy2(saved, output / saved.name)
    if sys.platform != 'darwin' or not which('swift'):
        return
    unknown = [{'id': row['id'], 'title': row['title']} for row in catalog if not row['language']]
    with TemporaryDirectory() as working:
        folder = Path(working)
        titles, predictions = folder/'titles.json', folder/'languages.json'
        titles.write_text(json.dumps(unknown, ensure_ascii=False), encoding='utf-8')
        try:
            subprocess.run(['swift', '-module-cache-path', str(folder/'cache'),
                            str(ROOT/'detect_language.swift'), str(titles), str(predictions)],
                           check=True, capture_output=True, timeout=180)
        except (OSError, subprocess.SubprocessError) as error:
            print(f'Распознавание языка пропущено: {error.__class__.__name__}', file=sys.stderr)
            return
        write_bundle(output / saved.name, json.loads(predictions.read_text(encoding='utf-8')))


def export(output, data=DATA):
    source = ROOT / 'web' if (ROOT / 'web').is_dir() else ROOT
    if output.resolve() in (ROOT, source):
        raise ValueError('Укажите отдельную папку для сборки сайта.')

    observations = [row for row in replay(data, settled_only=True) if row['source'] in PUBLIC_SOURCES]
    baseline = INPUT / 'openalex'
    if baseline.is_dir():
        observations = [*frozen(baseline), *observations]
    observations.extend(verified_versions(data))
    records, _ = canonical(observations)
    runs = [run for run in manifests(data)
            if run['status']!='running' and any(run['sources'].get(source) for source in PUBLIC_SOURCES)]
    if not runs or not records:
        raise ValueError('Сначала соберите метаданные хотя бы из одного источника.')
    ai_runs = {run['id'] for run in runs if run['input']['mode']=='recent-ai'}
    ai_ids = {identifier for identifier, item in records.items()
              if any(row.get('run') in ai_runs for row in item['observations'])}
    vocabulary, title_words, neighbors = prepare(records)

    output.mkdir(parents=True, exist_ok=True)
    for filename in ASSETS:
        copy2(source / filename, output / filename)
    html = (source / 'index.html').read_text(encoding='utf-8')
    html = html.replace('data-theme="prism"', 'data-theme="index" data-static', 1)
    html = html.replace('href="/export/graph.nt.gz"', 'href="graph.nt.gz"', 1)
    if 'src="public-refresh.js"' not in html:
        html = html.replace('<script defer src="app.js">', '<script defer src="public-refresh.js"></script>\n  <script defer src="app.js">', 1)
    (output / 'index.html').write_text(html, encoding='utf-8')
    (output / '.nojekyll').touch()

    catalog = []
    shards = defaultdict(dict)
    for identifier, item in records.items():
        shard = key(identifier)[0]
        index_entry = compact(item) | {'detailShard': shard}
        if identifier in ai_ids:
            index_entry['ai'] = True
        catalog.append(index_entry)
        record = detail(item, {identifier: item})
        record['similar'] = related_titles(identifier, item, vocabulary, title_words, records)
        shards[shard][identifier] = record
    export_languages(output, source, catalog)
    for shard, items in shards.items():
        write_bundle(output / f'detail-{shard}.bin', items)
    today = datetime.now(timezone(timedelta(hours=3))).date()
    cutoff = (today - timedelta(days=89)).isoformat()
    totals = Counter(item['language'] for item in catalog)
    metrics = dict(unique=len(catalog), russian=totals['ru'], english=totals['en'], ai=len(ai_ids),
                   freshness=dict(year=today.year, as_of=today.isoformat(), days_90=sum(
                       len(item['published']) == 10 and cutoff <= item['published'] <= today.isoformat()
                       for item in catalog)))
    collected_at = max(run.get('finished') or run['started'] for run in runs)
    counts = dict(sorted(Counter(source for item in catalog for source in item['sources']).items()))
    rdf_parts = export_graph(output, records)
    write_bundle(output / 'catalog.bin', dict(catalog=catalog, metrics=metrics, collectedAt=collected_at,
                                              sourceCounts=counts, rdfParts=rdf_parts, version=key(collected_at, metrics)))
    write_bundle(output / 'neighbors.bin', neighbors)
    print(json.dumps(dict(metrics=metrics, sources=counts, rdfParts=rdf_parts), ensure_ascii=False))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=ROOT / '_site')
    parser.add_argument('--data', type=Path, default=DATA)
    parser.add_argument('--collect', choices=MODES)
    parser.add_argument('--sources', nargs='+', choices=SOURCES, default=SOURCES)
    parser.add_argument('--query', default='')
    parser.add_argument('--limit', type=int, default=220)
    args = parser.parse_args()
    if args.collect:
        if not 1 <= args.limit <= 6000:
            parser.error('Лимит должен быть от 1 до 6000.')
        collect(args.query, args.collect, args.limit, progress=print, sources=args.sources, folder=args.data)
    export(args.out, args.data)
