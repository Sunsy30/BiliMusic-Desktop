"""Report only BiliMusic's audio route, never other apps' streams or titles."""
import json
from pathlib import Path
import subprocess
import sys


def run(*args):
    try:
        return subprocess.check_output(args, text=True, timeout=4, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return ''


def streams(raw, pid):
    return [item.get('sink') for item in json.loads(raw or '[]')
            if str(item.get('properties', {}).get('application.process.id')) == str(pid)]


def nodes(raw, pid):
    return [item['id'] for item in json.loads(raw or '[]')
            if item.get('type') == 'PipeWire:Interface:Node'
            and str(item.get('info', {}).get('props', {}).get('application.process.id')) == str(pid)]


if __name__ == '__main__':
    if sys.argv[1:] == ['--check']:
        assert streams('[{"properties":{"application.process.id":"12"},"sink":4},{"sink":7}]', 12) == [4]
        assert nodes('[{"id":7,"type":"PipeWire:Interface:Node","info":{"props":{"application.process.id":12}}}]',12) == [7]
        assert nodes('', 12) == []
        print('PID filtering PASS')
    else:
        target = int(sys.argv[1])
        maps = Path(f'/proc/{target}/maps').read_text().splitlines()
        print(json.dumps({
            'pid': target,
            'libraries': sorted({s.split('/')[-1] for s in maps if any(key in s for key in
                              ('libasound', 'libpipewire', 'libpulse', 'libwebkit2gtk', 'libgstreamer'))}),
            'pulse_sinks': streams(run('pactl', '--format=json', 'list', 'sink-inputs'), target),
            'pipewire_nodes': nodes(run('pw-dump'), target),
            'mpris': run('playerctl', '-p', 'BiliMusic', 'status').strip() or None,
        }))
