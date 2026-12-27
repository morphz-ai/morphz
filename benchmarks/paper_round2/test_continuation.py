from contextlib import closing
import json
from pathlib import Path
import sqlite3
from unittest import TestCase

from .ecs_resume import pending_scope, PARENT, REVISION, replace_once
from .paired_statistics import final_contrast, matched_state
from .round2_costs import aggregate, break_even, harbor_costs, infrastructure
from .terminal_results import cohort, label
from .terminal_costs import components, pool
from .tool_inventory import indexed
from .usage_events import QUERY, check, records, signature


class ContinuationTests(TestCase):
    def test_tool_inventory_counts_follow_topic_cursor(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("CREATE TABLE events(topic TEXT,payload TEXT); CREATE INDEX idx_events_topic ON events(topic);")
            db.executemany("INSERT INTO events VALUES (?,?)",
                           [(str(n % 2), str(n)) for n in range(67)])
            self.assertEqual([x for (x,) in indexed(db, "0", "CAST(payload AS INTEGER)")],
                             list(range(0,67,2)))

    def test_scoring_timeout_is_neither_a_zero_nor_an_unstarted_task(self):
        plan = Path(__file__).resolve().parents[2]/"docs/research/paper_evaluation/second_round_20261227/paired.lock.json"
        pairs = [[j["rank"], j["task"], 1, 1, ""] for j in json.loads(plan.read_text())["jobs"]
                 if not j["missing"] and j["rank"] not in (1,3,7)]
        pairs[0][2] = "进行中"
        self.assertIsNone(final_contrast(pairs))
        pairs[0][2] = "评分超时"
        complete = final_contrast(pairs)
        self.assertEqual(complete["pairs"], 49)
        self.assertEqual(complete["right_available"], 50)
        self.assertEqual(complete["passed"], [49,49])
        self.assertEqual(final_contrast(pairs, staged=True)["pairs"], 48)

    def test_input_gap_components_use_tokens_and_never_add_reasoning_twice(self):
        x = dict(requests=1, input=200, cached=100, output=10, reasoning=7, weighted=155)
        y = dict(requests=1, input=100, cached=20, output=5, reasoning=3, weighted=106)
        self.assertAlmostEqual(pool([x, y])["hit"], .4)
        self.assertEqual(components(pool([x]), pool([y]))["components"],
                         dict(uncached=20, cached=4, output=25))
        self.assertIsNone(components(pool([x]), pool([x]))["fractions"]["cached"])

    def test_skill_bootstrap_neither_replaces_a_score_nor_adds_a_model_attempt(self):
        self.assertEqual(label(15, "codex"), "p1-15s-codex")
        self.assertEqual(label(3, "morphz"), "p0-03-morphz")
        self.assertEqual(label(53, "morphz"), "p1-53-morphz")
        early = dict(finished="yes", valid=False, error="ValueError", reward=None, elapsed=1)
        real = dict(finished="yes", valid=True, error=None, reward=1, elapsed=3)
        jobs = {"p1-15-codex": early, "p1-15s-codex": real}
        [record] = harbor_costs({"trials": jobs}, {"p1-15s-codex": {"weighted": 5}})
        self.assertEqual(record["all"]["tasks"], 1)
        self.assertEqual(record["all"]["weighted"], 5)
        self.assertEqual(record["elapsed_sum"], 3)
        early.update(wire_count=1)
        self.assertEqual(harbor_costs({"trials": jobs}, {})[0]["all"]["tasks"], 2)

    def test_no_mixed_binary_or_pilot_and_no_dropping_failed_cost(self):
        hit = dict(valid=True, error=None, reward=1, elapsed=5, phases={"agent_execution": 3},
                   usage={"weighted": 2}, resources={"sample_sum_peak": 7})
        miss = dict(hit, reward=0, usage={"weighted": 4}, elapsed=11)
        r = dict(commit=REVISION, phase="p1", morphz=hit, codex=miss)
        s = dict(r, morphz=miss, codex=hit)
        result = cohort({4:r, 5:s}, [4, 5])
        self.assertEqual(result["estimate"]["only"], [1, 1])
        self.assertEqual(result["metrics"]["morphz"]["usage"]["per_success"], 6)
        self.assertEqual(result["metrics"]["codex"]["elapsed_median_s"], 8)
        for invalid in [dict(s, phase="p0"), dict(s, commit=PARENT)]:
            with self.assertRaises(AssertionError):
                cohort({4:r, 5:invalid}, [4, 5])

    def test_already_spent_trials_are_excluded(self):
        path=Path(__file__).resolve().parents[2]/"docs/research/paper_evaluation/second_round_20261227/paired.lock.json"
        doc=json.loads(path.read_text())
        todo=pending_scope(doc)
        planned=[j["rank"] for j in todo["jobs"] if j.get("order")]
        self.assertEqual(len(doc['jobs']),63)
        self.assertEqual(len(planned),49)
        self.assertFalse(set(planned).intersection((1,3,7,53,61)))
        with self.assertRaises(AssertionError):
            replace_once("duplicated string string","string","x")

    def test_cohorts_and_missing_prices(self):
        self.assertIsNone(aggregate([{'weighted':1},{}],1)['per_success'])
        self.assertEqual(aggregate([{'weighted':1},{'weighted':4}],1)['per_success'],5)
        self.assertIsNone(aggregate([{'weighted':2}],0)['per_success'])
        self.assertEqual(break_even(12,[1,3],[5,4])['attempts'],5)
        self.assertIsNone(break_even(12,[1,2],[1,2])['attempts'])
        self.assertIsNone(break_even(12,[1,None],[1,2]))
        a=dict(domain='travel',size=0,task='x',valid=True,score=1,snapshot='a',commit=PARENT)
        with self.assertRaises(ValueError):
            matched_state([a,dict(a,size=100,commit=REVISION)])
        doc={'trials':{k:dict(finished='yes',valid=True,reward=0,error=None,elapsed=9)
                       for k in ['p0-01-codex','p1-53-codex','p1-61-codex']}}
        self.assertEqual([(x['phase'],x['commit'],x['all']['tasks']) for x in harbor_costs(doc,{})],
                         [('p0',PARENT,1),('p1',PARENT,1),('p1',REVISION,1)])

    def test_elapsed_not_sum_of_parallel_durations(self):
        doc=dict(phase_boundaries=[[1798309242,8,100],[1798309940,16,120]],
                 epoch=1798313468,node_tx='210',boot=1798309868)
        result=infrastructure(doc)
        self.assertEqual(len(result["windows"]),2)
        self.assertAlmostEqual(result['estimate'],2.616945+4.313)
        self.assertFalse(result['windows'][-1]['closed'])

    def test_prefix_and_index(self):
        with closing(sqlite3.connect(':memory:')) as db:
            db.executescript('CREATE TABLE events(topic TEXT,payload TEXT); CREATE INDEX idx_events_topic ON events(topic);')
            db.executemany('INSERT INTO events VALUES (?,?)',[('runtime/model_usage','{}')]*34)
            plan=str(db.execute('EXPLAIN QUERY PLAN '+QUERY,(1,)).fetchall())
            self.assertIn('idx_events_topic',plan)
            self.assertIn('rowid>?',plan)
            self.assertEqual(len(list(records(db,2))),32)
            self.assertEqual(len(list(records(db,33))),1)

    def test_usage_match_requires_whole_filtered_sequence(self):
        row=dict(ordinal=1,model='m',effort='high',input=12,cached=8,output=4,reasoning=1,digest='12'*32)
        evt=['before_filter','critical_projection',1,0,12,8,4,1,'m','high']
        self.assertEqual(check([evt],[row])['matched'],0)
        self.assertEqual(check([evt],[row],filtered=True)['ordered_usage_matches'],1)
        self.assertEqual(check([evt,evt],[row],filtered=True)['matched'],0)
        self.assertEqual(check([evt],[dict(row,input=5)],filtered=True)['matched'],0)
        evt[0]=signature(row)
        self.assertEqual(check([evt],[row])['critical_projection'],1)
        self.assertEqual(check([evt],[row,row])['ambiguous'],1)

    def test_unmetered_failure_is_not_free(self):
        from .reconcile_live import total
        ok=dict(model='gpt-6.3-astra',effort='high',id='a',http=200,started=4,elapsed=2,
                input=100,cached=10,output=5,reasoning=3)
        out=total([dict(http=408,started=1,elapsed=1),ok])
        self.assertIsNone(out['weighted'])
        self.assertEqual(out['requests'],2)
        self.assertEqual(out['known_subtotal']['requests'],1)
        self.assertEqual(out['known_subtotal']['weighted'],115.5)

    def test_sealed_pairs_reproduce(self):
        from .reconcile_live import read, lines, fingerprint
        from .round2_costs import state_costs
        root=Path(__file__).resolve().parents[2]/'docs/research/paper_evaluation/second_round_20261227'
        f=root/'state-observations.jsonl'
        evidence=read(root/'state-results.json')
        self.assertEqual(evidence['sha256'][f.name],fingerprint(f))
        jobs=[dict(j,scored=True,usage={}) for j in lines(f)]
        self.assertEqual(len(jobs),600)
        self.assertEqual(sum(j['score'] for j in jobs),484)
        self.assertEqual(sum(j['valid'] for j in jobs),599)
        self.assertEqual(sum(j['score'] for j in jobs if j['valid']),483)
        res=state_costs(jobs,read(root/'training.json'))
        self.assertEqual(res['contrasts'],evidence['contrasts'])

    def test_regrade_is_separate_from_official(self):
        from .reconcile_live import read, fingerprint
        root=Path(__file__).resolve().parents[2]/'docs/research/paper_evaluation/second_round_20261227'
        plan=read(root/'staging.lock.json')
        self.assertEqual(len(plan['ranks']),49)
        self.assertNotIn(61,plan['ranks'])
        self.assertEqual(plan['sha256']['staging-receipt.json'],fingerprint(root/'staging-receipt.json'))
        results=read(root/'staging-diagnostic.json')
        for arm in ('morphz','codex'):
            r=results[arm]
            self.assertNotEqual(r['source_result'],r['result'])
            self.assertEqual(r['raw_reward'],0)
            self.assertEqual(r['separate_reward']['reward'],1)
