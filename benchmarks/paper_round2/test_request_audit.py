import unittest

from .request_audit import aggregate, arm_detail, decompose, stage


def row(t, tokens, *, tools=None):
    fields = {"tools": {"input_tokens":tools, "cached_tokens":0}} if tools is not None else {}
    attr = dict(items={"m":{"input_tokens":tokens-(tools or 0)}}, request_fields=fields)
    usage = dict(input_tokens=tokens, input_tokens_details={"cached_tokens":0},
                 output_tokens=10, attribution=attr)
    return dict(usage=usage, t=t, sha=str(t), elapsed=2, status=200)


class RequestAuditTests(unittest.TestCase):
    def test_time_windows_and_non_model_gaps(self):
        rows=[row(12,111),row(372,200),row(375,202),row(732,100)]
        part=stage(rows,6,12)
        self.assertEqual((part["first"],part["last"],part["count"]),(2,3,2))
        self.assertEqual(part["next_within_2s"],1)
        self.assertEqual(part["input"],402)
        self.assertEqual(stage(rows,12)["count"],1)

    def test_reuse_and_absent_tool_fields_are_distinct(self):
        raw=[row(5,110,tools=50),row(8,106),row(11,111)]
        raw[-1]["usage"].pop("attribution")
        result=arm_detail(raw)
        self.assertEqual(result["attributed"],2)
        self.assertEqual(result["tool_field_n"],1)
        self.assertEqual(result["adjacent"],2)
        self.assertEqual(result["decreases"],[dict(before_index=1,before=110,after=106)])
        self.assertIsNone(arm_detail([row(0,1)])["first_tools"])

    def test_signed_differences_and_symmetric_decomposition(self):
        def case(n,m):
            return dict(morphz={"requests":n},codex={"requests":m},diff=n-m)
        pooled=aggregate([case(5,1),case(1,2)])
        self.assertEqual([pooled[k] for k in ("positive","negative","net")],[4,-1,3])
        a,b=dict(requests=2,weighted=40),dict(requests=1,weighted=10)
        x=decompose(dict(morphz=a,codex=b))
        y=decompose(dict(morphz=b,codex=a))
        self.assertAlmostEqual(x["count_share"],.5)
        self.assertAlmostEqual(x["per_request_term"],-y["per_request_term"])
        self.assertIsNone(decompose(dict(morphz=a,codex=a))["count_share"])
