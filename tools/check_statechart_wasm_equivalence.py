#!/usr/bin/env python3
"""Guard the frozen shared statechart microstep algorithm.

The desktop and SWI-WASM executors intentionally have different drivers and
runtime integrations.  From select_transitions/2 onward they share the
transition-selection and entry/exit algorithm.  This check removes only the
documented host-specific differences (debug output, observational source indices
and desktop invoked-actor shutdown) before comparing that region byte-for-byte.
"""

from pathlib import Path
import argparse
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "prolog/web_prolog/statechart_exec.pl"
WASM = ROOT / "prolog/web_prolog/wasm/statechart_wasm_exec.pl"
RUNTIME_DESKTOP = ROOT / "prolog/web_prolog/statechart_runtime.pl"
RUNTIME_WASM = ROOT / "prolog/web_prolog/wasm/statechart_wasm_runtime.pl"
MARKER = "select_transitions(Event, EnabledTransitions) :-"
RUNTIME_MARKER = "ordered_add(State, States, NewStates) :-"


def shared_region(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    _, marker, region = text.partition(MARKER)
    if not marker:
        raise ValueError(f"shared-region marker missing in {path}")
    return marker + region


def runtime_shared_region(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    _, marker, region = text.partition(RUNTIME_MARKER)
    if not marker:
        raise ValueError(f"runtime shared-region marker missing in {path}")
    # Invocation is intentionally host-specific: desktop starts actors while
    # WASM defers <spawn>.  Everything before it is frozen shared helper code.
    before_invoke, invoke_marker, _ = region.partition("invoke(State) :-")
    if not invoke_marker:
        # The WASM no-op uses an ignored variable in its head.
        before_invoke, invoke_marker, _ = region.partition("invoke(_State) :-")
    if not invoke_marker:
        raise ValueError(f"runtime invocation marker missing in {path}")
    region = before_invoke
    return marker + region


def strip_inspection(text: str) -> str:
    """Reverse only the documented observation wrappers, never algorithm clauses.

    Exact helper bodies are intentional: changing guard evaluation or transition
    identity must fail equivalence rather than disappear with the trace code.
    The fourth transition field carries a source index, not execution state.
    """
    text = text.replace('''evaluate_traced_condition(Source, Index, Condition) :-
    ( evaluate_condition(Condition)
    -> inspection_emit(guard_result(Source, Index, true))
    ;  inspection_emit(guard_result(Source, Index, false)), fail
    ).
''', '')
    text = text.replace('''transition_identity(t(Source, Targets, Actions, _), t(Source, Targets, Actions)) :- !.
transition_identity(Value, Value).
''', '')
    text = re.sub(r"clause\((statechart_wasm:(?:after_transition|transition)\([^\n]+\)), true, Clause\),", r"\1,", text)
    text = text.replace('statechart_wasm:after_transition(Source, Key, _Delay, Condition, Targets, Actions),',
                        'statechart_wasm:after_transition(Source, Key, _Delay,\n                                      Condition, Targets, Actions),')
    text = re.sub(r"\n    statechart_wasm:transition_debug\((?:Source|Ancestor), Index, Clause\),", '', text)
    text = re.sub(r"evaluate_traced_condition\((?:Source|Ancestor), Index, Condition\)", 'evaluate_condition(Condition)', text)
    text = text.replace('''trace_emit(transition(State, Targets, ExitSet, EntrySet)),
    inspection_emit(transition_fired(State, Index)).''', 'trace_emit(transition(State, Targets, ExitSet, EntrySet)).')
    text = re.sub(r"\bt\(([^(),\n]+), ([^(),\n]+), ([^(),\n]+), (?:Index|_)\)", r"t(\1, \2, \3)", text)
    text = text.replace('''dedup([H|Rest], Seen, Deduped) :-
    transition_identity(H, Key),
    (   memberchk(Key, Seen)''', '''dedup([H|Rest], Seen, Deduped) :-
    (   memberchk(H, Seen)''')
    text = text.replace('dedup(Rest, [Key|Seen], Tail)', 'dedup(Rest, [H|Seen], Tail)')
    return text


def normalise(text: str, desktop: bool) -> str:
    if not desktop:
        text = strip_inspection(text)
    text = text.replace("statechart_wasm:rethrow_reserved", "control_guard:rethrow_reserved")
    text = text.replace("statechart_wasm_exec", "statechart_exec")
    text = text.replace("statechart_wasm", "statechart_actor")

    # Documentation belongs to the host-facing modules and is allowed to
    # differ; the executable clauses below are the frozen contract.
    text = re.sub(r"(?ms)^%![\s\S]*?(?=^[a-z_][A-Za-z0-9_]*\(|\Z)", "", text)

    # Invoked-actor shutdown on state exit is host-specific: the desktop
    # exits the child actor (forall(invoked, exit(Pid, stop))); the WASM port
    # cancels the browser worker via the bridge and consumes the record
    # (forall(retract(invoked), cancel_invoked_child(Pid))).  Strip the
    # cancellation forall, in either form, from both sides so the shared exit
    # algorithm is compared without it.
    text = re.sub(r"\n\s*forall\((?:retract\()?statechart_actor:invoked\(State, Pid\)[^\n]*\),", "", text)

    if desktop:
        # Desktop-only diagnostics.  The WASM port has no debug stream.
        text = re.sub(r",\n\s*debug\([\s\S]*?\]\)\.", ".", text)

    lines = [line.rstrip() for line in text.splitlines()]
    return "\n".join(
        line for line in lines
        if line.strip() and not line.lstrip().startswith("%")
    ) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--native-root', type=Path)
    parser.add_argument('--wasm-dir', type=Path,
                        default=None)
    args = parser.parse_args()
    if args.native_root is None:
        import hashlib,json
        pin=json.loads((ROOT/'dependencies/native-schema.json').read_text())
        wasm=args.wasm_dir or ROOT/'web/wasm'
        checks={
            'schema':hashlib.sha256((wasm/'sxml_schema.pl').read_bytes()).hexdigest()==pin['schema_sha256'],
            'shared microstep algorithm':hashlib.sha256(normalise(shared_region(wasm/'statechart_wasm_exec.pl'),False).encode()).hexdigest()==pin['exec_normalized_sha256'],
            'shared runtime helpers':hashlib.sha256(normalise(runtime_shared_region(wasm/'statechart_wasm_runtime.pl'),False).encode()).hexdigest()==pin['runtime_normalized_sha256']}
        for label,passed in checks.items():print('pinned statechart '+label+': '+('PASS' if passed else 'FAIL'))
        return int(not all(checks.values()))
    if args.wasm_dir is None:args.wasm_dir=ROOT/'web/wasm'
    global DESKTOP, WASM, RUNTIME_DESKTOP, RUNTIME_WASM
    DESKTOP = args.native_root / 'prolog/web_prolog/statechart_exec.pl'
    RUNTIME_DESKTOP = args.native_root / 'prolog/web_prolog/statechart_runtime.pl'
    WASM = args.wasm_dir / 'statechart_wasm_exec.pl'
    RUNTIME_WASM = args.wasm_dir / 'statechart_wasm_runtime.pl'
    native_schema = args.native_root / 'prolog/web_prolog/wasm/sxml_schema.pl'
    browser_schema = args.wasm_dir / 'sxml_schema.pl'
    if native_schema.read_bytes() != browser_schema.read_bytes():
        print('statechart shared schema: FAIL (package revisions differ)', file=sys.stderr)
        return 1
    print('statechart shared schema: PASS')
    desktop = normalise(shared_region(DESKTOP), desktop=True)
    wasm = normalise(shared_region(WASM), desktop=False)
    import difflib
    checks = [
        ("shared microstep algorithm", desktop, wasm, DESKTOP, WASM),
        ("shared runtime helpers",
         normalise(runtime_shared_region(RUNTIME_DESKTOP), desktop=True),
         normalise(runtime_shared_region(RUNTIME_WASM), desktop=False),
         RUNTIME_DESKTOP, RUNTIME_WASM),
    ]
    failed = False
    for label, left, right, left_path, right_path in checks:
        if left == right:
            print(f"statechart WASM {label}: PASS")
            continue
        failed = True
        print(f"statechart WASM {label}: FAIL", file=sys.stderr)
        sys.stderr.writelines(difflib.unified_diff(
            left.splitlines(keepends=True), right.splitlines(keepends=True),
            fromfile=str(left_path), tofile=str(right_path)
        ))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
