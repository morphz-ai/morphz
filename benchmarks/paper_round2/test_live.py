"""No paid services, stored account or external fixtures."""
from pathlib import Path
import json
from tempfile import TemporaryDirectory
from unittest import TestCase

from .ecs_queue import reserve, fits
from .reconcile_live import get_wire, common, total, match
from .paired_statistics import compare, wire_signature, matched_state
from .round2_meter import accept
from .state_queue import order


class LedgerTests(TestCase):
    def test_model_guard(self):
        v=dict(model="gpt-6.3-astra",reasoning={"effort":"high"})
        self.assertTrue(accept(v))
        self.assertFalse(accept(dict(v,model="wrong")))
        self.assertFalse(accept(dict(v,reasoning={"effort":"medium"})))
        self.assertFalse(accept(dict(v,tools=[{"type":"web_search"}])))

    def test_include_zero_hit_and_failed_requests(self):
        base=dict(http=200,model="gpt-6.3-astra",effort="high",started=1,elapsed=.5,
                  input=100,output=17,cached=0,reasoning=4,id="x")
        rows=[base,dict(base,id="retry",http=503,input=200,cached=150)]
        actual=total(rows)
        self.assertEqual(actual["zero_hits"],1)
        self.assertEqual(actual["non200"],1)
        self.assertEqual(actual["hit"],.5)
        self.assertIsNone(actual["write"])
        self.assertEqual(actual["weighted"],150+7.5+170)
        self.assertIsNone(total([dict(base,cached=None)])["weighted"])
        self.assertIsNone(total([])["hit"])

    def test_reordered_responses_and_partial_last_line(self):
        with TemporaryDirectory() as n:
            d=Path(n)
            base=dict(request="a",phase="start",digest="55"*32,
                      requested="gpt-6.3-astra",requested_effort="high")
            b=dict(base,request="b",digest="00"*32)
            rows=[base,b,dict(b,phase="end",id="B"),dict(base,phase="end",id="A"),
                  dict(base,request="c")]
            file=d/"one-wire.jsonl"
            file.write_text("".join(json.dumps(r)+"\n" for r in rows)+'{"')
            data,pending=get_wire(d)
            self.assertEqual(1,pending)
            self.assertEqual(match(data["one"])["AAAAAAAAAAAAAAAAAAAAAA"]["id"],"B")
            self.assertEqual(wire_signature(data["one"]),wire_signature(data["one"][::-1]))
            with self.assertRaises(AssertionError):
                match([base,base])
            file.write_text("".join(json.dumps(r)+"\n" for r in rows+[dict(base,request="c",phase="end",id="A")]))
            with self.assertRaises(AssertionError):
                get_wire(d)

    def test_prefix_cannot_extrapolate(self):
        a={"stride":1,"items":3,"prefixes":["a","b","c"]}
        b=dict(a,prefixes=["a","b","d"])
        self.assertEqual(common(a,b),2)
        self.assertIsNone(common(a,dict(b,stride=16)))
        self.assertIsNone(common(a,dict(b,items=4)))

    def test_partial_comparison_and_discordance(self):
        left={"a":1,"b":1,"c":0,"d":0,"e":1}
        right={"a":0,"b":1,"c":0,"d":1,"f":1}
        x=compare(left,right,samples=1000)
        self.assertEqual(x["pairs"],4)
        self.assertEqual(x["only"],[1,1])
        self.assertEqual(x["both_pass"],1)
        self.assertEqual(x["both_fail"],1)
        self.assertEqual(x["mcnemar_exact_two_sided"],1)
        self.assertEqual(x,compare(left,right,samples=1000))
        self.assertEqual(compare({},left)["pairs"],0)
        with self.assertRaises(ValueError):
            compare(left,{"g":None})

    def test_snapshot_reuse_and_heldout_identity(self):
        a=dict(domain="travel",task="t1",size=0,snapshot="s1",score=0,valid=True)
        b=dict(a,size=100,snapshot="s2",score=1)
        s=matched_state([a,b,dict(a,task="missing",valid=False,score=None)])
        self.assertEqual(s["100"]["by_domain"]["travel"],1)
        self.assertIsNone(s["100"]["estimate"])
        with self.assertRaises(AssertionError):
            matched_state([a,dict(a,snapshot="s2",task="t2")])
        with self.assertRaises(AssertionError):
            matched_state([b,b])
        self.assertEqual(len(set(order())),600)

    def test_admission_budget(self):
        b=dict(resources={"main":[2,4096,10240],"verifier":[4,4096,10240],
                          "services":[{"main":False,"cpu":None}]})
        self.assertEqual(reserve(b),[5,7168,14336])
        active={"other":(None,[2,4096,10240])}
        self.assertTrue(fits(reserve(b),active,65536))
        self.assertFalse(fits(reserve(b),active,34000))
        self.assertFalse(fits([8,16384,20000],active,120000))
        self.assertTrue(fits([8,16384,20000],{},120000))
        self.assertFalse(fits([16,16384,20000],{},120000))
