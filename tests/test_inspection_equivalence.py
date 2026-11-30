"""Observation exemptions must preserve the pinned execution algorithm."""
import hashlib,json,sys,unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'tools'))
from check_statechart_wasm_equivalence import normalise,shared_region
class InspectionEquivalence(unittest.TestCase):
    def setUp(self):
        self.source=shared_region(ROOT/'prolog/web_prolog/wasm/statechart_wasm_exec.pl')
        self.expected=json.loads((ROOT/'dependencies/native-schema.json').read_text())['exec_normalized_sha256']
    def digest(self,source):
        return hashlib.sha256(normalise(source,False).encode()).hexdigest()
    def test_observations_preserve_the_original_pin(self):
        self.assertEqual(self.digest(self.source),self.expected)
    def test_guard_re_evaluation_is_not_exempted(self):
        changed=self.source.replace('( evaluate_condition(Condition)','( evaluate_condition(Condition), evaluate_condition(Condition)')
        self.assertNotEqual(changed,self.source)
        self.assertNotEqual(self.digest(changed),self.expected)
    def test_transition_identity_change_is_not_exempted(self):
        changed=self.source.replace('transition_identity(t(Source, Targets, Actions, _), t(Source, Targets, Actions)) :- !.','transition_identity(t(Source, Targets, Actions, Index), t(Source, Targets, Index)).')
        self.assertNotEqual(self.digest(changed),self.expected)
    def test_priority_and_conflict_mutations_are_not_exempted(self):
        for old,new in [('once(select_transition(Event, State, EnabledTransition))','select_transition(Event, State, EnabledTransition)'),('remove_conflicting_transitions(EnabledTransitions1, EnabledTransitions)','reverse(EnabledTransitions1, EnabledTransitions)')]:
            changed=self.source.replace(old,new)
            self.assertNotEqual(changed,self.source)
            self.assertNotEqual(self.digest(changed),self.expected)
if __name__=='__main__':unittest.main()
