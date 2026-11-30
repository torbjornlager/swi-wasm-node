% Runtime inspection observes execution; it must not drive it.
:- use_module(browser_prolog(statechart_wasm)).
:- begin_tests(inspection_runtime).
:- dynamic captured/1.
record(Event) :- assertz(captured(Event)).
setup_trace :-
    statechart_wasm_runtime:clean,
    retractall(captured(_)),
    statechart_wasm:set_trace_enabled(true),
    statechart_wasm:set_inspection_enabled(true),
    statechart_wasm:set_trace_hook(plunit_inspection_runtime:record).
cleanup_trace :- statechart_wasm:clear_trace_hook, statechart_wasm:set_inspection_enabled(false), statechart_wasm_runtime:clean.

test(exact_guarded_handler_and_one_evaluation, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="a"><datamodel>:- dynamic checks/1. checks(0). check :- retract(checks(N)), M is N+1, assertz(checks(M)).</datamodel><state id="a"><go on="next" if="fail" to="b"/><go on="next" if="check" to="b"/><go on="next" to="b"/></state><state id="b"/></statechart>',
    statechart_start(text(XML)),
    statechart_send(next),
    assertion(captured(guard_result(a, 0, false))),
    assertion(captured(guard_result(a, 1, true))),
    assertion(captured(transition_fired(a, 1))),
    assertion(\+ captured(guard_result(a, 2, _))),
    assertion(statechart_wasm:checks(1)),
    captured(datamodel_snapshot(_, [data('#root', Facts, false)])),
    member('checks(1).', Facts), !.

test(mixed_delayed_and_event_indices, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="a"><state id="a"><go after="50" to="b"/><go on="next" to="b"/></state><state id="b"/></statechart>',
    statechart_wasm_model:statechart_wasm_parse_text(XML),
    assertion(statechart_wasm_exec:select_transition(next, a, t(a, [b], [], 1))),
    assertz(statechart_wasm:configuration([a])),
    statechart_wasm:after_transition(a, Key, _, _, _, _),
    assertz(statechart_wasm:after_timer(a, Key, test_timer)),
    statechart_wasm_exec:select_after_transition(a, Key, test_timer, [_]),
    assertion(captured(transition_fired(a, 0))).

test(eventless_and_targetless_ids, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="a"><state id="a"><go to="b"/></state><state id="b"><go on="tick"/></state></statechart>',
    statechart_start(text(XML)), statechart_send(tick),
    assertion(captured(transition_fired(a, 0))),
    assertion(captured(transition_fired(b, 0))),
    statechart_configuration(Config), assertion(member(b, Config)),
    findall(1, captured(macrostep_complete), Complete), assertion(length(Complete, 2)).

test(priority_and_ancestor_fallback, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="parent"><state id="parent" initial="child"><state id="child"><go on="next" if="fail" to="b"/></state><go on="next" to="b"/></state><state id="b"/></statechart>',
    statechart_start(text(XML)), statechart_send(next),
    assertion(captured(guard_result(child, 0, false))),
    assertion(captured(transition_fired(parent, 0))).

test(parallel_selection_preserved, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="p"><parallel id="p"><state id="r1" initial="a"><state id="a"><go on="next" to="b"/></state><state id="b"/></state><state id="r2" initial="c"><state id="c"><go on="next" to="d"/></state><state id="d"/></state></parallel></statechart>',
    statechart_start(text(XML)), statechart_send(next),
    assertion(captured(transition_fired(a, 0))), assertion(captured(transition_fired(c, 0))),
    statechart_configuration(Config), assertion(member(b, Config)), assertion(member(d, Config)).

test(restart_clears_debug_keys, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="a"><state id="a"><go on="tick"/></state></statechart>',
    statechart_start(text(XML)), statechart_send(tick), statechart_start(text(XML)), statechart_send(tick),
    findall(Index, statechart_wasm:transition_debug(a, Index, _), Indices), assertion(Indices == [0]).
test(indices_do_not_change_deduplication) :-
    statechart_wasm_exec:dedup([t(s, [f], [true], 0), t(s, [f], [true], 1)], Result),
    assertion(Result == [t(s, [f], [true], 0)]).

test(ordinary_trace_is_unchanged_without_inspection, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    statechart_wasm:set_inspection_enabled(false),
    XML = '<statechart version="0.2" initial="s"><datamodel>value(1).</datamodel><state id="s"><go on="next" if="value(1)" to="f"/></state><final id="f"/></statechart>',
    statechart_start(text(XML)), statechart_send(next),
    findall(Event, captured(Event), Events),
    assertion(Events == [configuration([s]), external_event(next),
                         transition(s, [f], [s], [f]), microstep([s], [f]), configuration([f])]).

fail_hook(_) :- fail.
throw_hook(_) :- throw(observer_failed).

test(failing_observer_does_not_change_execution, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    statechart_wasm:set_trace_hook(plunit_inspection_runtime:fail_hook),
    statechart_start(text('<statechart version="0.2" initial="a"><state id="a"><go on="next" to="b"/></state><state id="b"/></statechart>')),
    statechart_send(next), statechart_in(b).

test(throwing_observer_does_not_change_execution, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    statechart_wasm:set_trace_hook(plunit_inspection_runtime:throw_hook),
    statechart_start(text('<statechart version="0.2" initial="a"><state id="a"><go on="next" to="b"/></state><state id="b"/></statechart>')),
    statechart_send(next), statechart_in(b).

:- end_tests(inspection_runtime).

:- begin_tests(inspection_datamodel).
:- dynamic captured/1.
record(Event) :- assertz(captured(Event)).
setup_trace :-
    statechart_wasm_runtime:clean,
    retractall(captured(_)),
    statechart_wasm:set_trace_enabled(true),
    statechart_wasm:set_inspection_enabled(true),
    statechart_wasm:set_trace_hook(plunit_inspection_datamodel:record).
cleanup_trace :- statechart_wasm:clear_trace_hook, statechart_wasm:set_inspection_enabled(false), statechart_wasm_runtime:clean.

test(owners_and_no_rule_execution, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="a"><datamodel>value(root). danger :- throw(rule_was_called).</datamodel><state id="a"><datamodel>other(child).</datamodel></state></statechart>',
    statechart_start(text(XML)),
    captured(datamodel_snapshot([a], Data)),
    member(data('#root', RootClauses, false), Data),
    assertion(member('value(root).', RootClauses)),
    assertion(member('danger :-\n    throw(rule_was_called).', RootClauses)),
    assertion(member(data(a, ['other(child).'], false), Data)).

test(complete_snapshot, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    XML = '<statechart version="0.2" initial="a"><datamodel>:- forall(between(1,55,N), assertz(value(N))).</datamodel><state id="a"/></statechart>',
    statechart_start(text(XML)),
    captured(datamodel_snapshot([a], [data('#root', Facts, false)])),
    assertion(length(Facts, 55)),
    assertion(member('value(55).', Facts)).

test(complete_long_clause, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    length(Codes, 400), maplist(=(0'a), Codes), atom_codes(Value, Codes),
    format(string(XML), '<statechart version="0.2" initial="a"><datamodel>value(~w).</datamodel><state id="a"/></statechart>', [Value]),
    statechart_start(text(XML)),
    captured(datamodel_snapshot([a], [data('#root', [Fact], false)])),
    format(atom(Expected), 'value(~w).', [Value]),
    assertion(Fact == Expected).

test(disabled_trace, [setup(setup_trace), cleanup(cleanup_trace)]) :-
    statechart_wasm:set_trace_enabled(false),
    statechart_start(text('<statechart version="0.2" initial="a"><datamodel>value(1).</datamodel><state id="a"/></statechart>'), ''),
    assertion(\+ captured(datamodel_snapshot(_, _))).
:- end_tests(inspection_datamodel).
