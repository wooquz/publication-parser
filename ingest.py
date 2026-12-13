"""Parsers for the submitted input and the normalized observation format."""
import csv
import hashlib
import json
import re
import unicodedata
from collections import defaultdict
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent
VERSION = "1.0"
DOI = re.compile(r'10\.\d{4,9}/[^\s<>"\]]+', re.I)

def doi(value):
    match = DOI.search(unquote(str(value or '')))
    return match.group().rstrip('.,;)').lower() if match else ''

def norm(value):
    value = unicodedata.normalize('NFKC', str(value)).casefold().replace('ё','е')
    return ' '.join(re.findall(r'[^\W_]+', value))

def key(*parts):
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()[:24]

def rows(path):
    with path.open(encoding='utf-8-sig', newline='') as handle:
        return list(csv.DictReader(handle))

class Table(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.records = []
        self.line = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == 'tr':
            self.line = {'cells': [], 'link': ''}
        elif tag in ('td','th') and self.line is not None:
            self.cell = []
        elif tag == 'a' and self.line is not None:
            self.line['link'] = dict(attrs).get('href', '')

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in ('td','th') and self.cell is not None:
            self.line['cells'].append(''.join(self.cell).strip())
            self.cell = None
        elif tag == 'tr' and self.line is not None:
            self.records.append(self.line)
            self.line = None

def observation(source, sid, title, year=None, identifier='', **metadata):
    return dict(source=source, sid=str(sid), title=title.strip(), year=int(year) if str(year).isdigit() else None,
                doi=doi(identifier), **metadata)

def challenge(folder):
    for line, text in enumerate((folder/'incoming_notes.txt').read_text(encoding='utf-8-sig').splitlines(), 1):
        numbered = re.match(r'^\s*\d+\.\s*(.+)', text)
        if not numbered and not doi(text):
            continue
        payload = numbered.group(1) if numbered else text
        title = re.split(r'\s+\(\d{4}\)|\s+(?:DOI:|https?://)', payload, maxsplit=1, flags=re.I)[0].rstrip('. ')
        year = re.search(r'\((\d{4})\)', payload)
        yield observation('TXT', f'line:{line}', title, year[1] if year else None, payload,
                          url='input/challenge/incoming_notes.txt', fragment=text)
    table = Table()
    table.feed((folder/'incoming_table.html').read_text(encoding='utf-8-sig'))
    for i, record in enumerate(table.records[1:], 2):
        title, year, *_ = record['cells'] + ['']
        yield observation('HTML', f'row:{i}', title, year, record['link'],
                          url='input/challenge/incoming_table.html', fragment=' | '.join(record['cells']))

def frozen(folder):
    def labels(name):
        return {r['id']:r['name'] for r in rows(folder/f'{name}.csv')}
    names = {name: labels(name) for name in ('authors','institutions','topics')}
    edges = defaultdict(lambda: defaultdict(list))
    for relation, target in [('authors','author'),('institutions','institution'),('topics','topic')]:
        for row in rows(folder/f'edges_work_{target}.csv'):
            edges[row['work']][relation].append([row[target], names[relation].get(row[target], row[target])])
    for row in rows(folder/'works.csv'):
        sid = row['id']
        yield observation('OpenAlex B0', sid, row['title'], row['year'], row['doi'],
                          url=f'https://openalex.org/{sid}', kind=row['type'], **edges[sid])

def dump(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix+'.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, separators=(',',':')), encoding='utf-8')
    temporary.replace(path)
