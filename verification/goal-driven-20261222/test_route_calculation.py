import importlib.util
import json
from pathlib import Path
import unittest

path = Path('apps/agentloop-multi-runtime/custom-skills/drive-planner/scripts/calculate_route.py').resolve()
spec = importlib.util.spec_from_file_location('route_calculation', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def source(distances, total=None):
    return json.dumps({'schema': 'agentloop.runtimeResultEvidenceBundle/v1', 'sources': [{
        'sourceResultRef': {'resultId': 'route-source', 'producerRunId': 'fixture'}, 'source': {'sha256': 'fixture-version'},
        'value': {'distance': sum(distances) if total is None else total, 'duration': 72060,
                  'steps': [{'distance': n} for n in distances]}}]}).encode()


class RouteCalculation(unittest.TestCase):
    def test_wrong_fast_answer_is_source_mismatch(self):
        result = module.calculate(source([300000] * 6, 1997000), {'groups': [
            {'start': 0, 'end': 6}]})
        self.assertEqual(result['status'], 'source_mismatch')
        self.assertEqual(result['sourceDifferenceMeters'], '197000')
        self.assertIn('相差 197000 米', result['presentationMarkdown'])
        self.assertEqual(result['groups'][0]['displayKilometers'], 1800)
        self.assertNotIn('source_summary', result['evidenceReceipt']['evidenceKinds']['satisfied'])

    def test_valid_groups_cover_source_and_share_presentation_values(self):
        result = module.calculate(source([333400, 666600, 997000]), {'groups': [
            {'start': 0, 'end': 1}, {'start': 1, 'end': 3}]})
        self.assertEqual(result['status'], 'consistent')
        self.assertEqual(sum(g['displayKilometers'] for g in result['groups']), 1997)
        self.assertEqual(result['coverage'], 'complete')
        self.assertIn('20 小时 1 分钟', result['presentationMarkdown'])
        for group in result['groups']:
            self.assertIn(f"| {group['displayKilometers']} |", result['presentationMarkdown'])

    def test_gaps_overlaps_and_omitted_tails_are_rejected(self):
        for groups in [[{'start': 1, 'end': 3}],
                       [{'start': 0, 'end': 2}],
                       [{'start': 0, 'end': 2}, {'start': 1, 'end': 3}]]:
            with self.assertRaises(ValueError):
                module.calculate(source([1, 2, 3]), {'groups': groups})

    def test_brief_mode_does_not_create_segment_obligation(self):
        result = module.calculate(source([1000, 2000]), {})
        self.assertEqual(result['groups'], [])
        self.assertEqual(result['coverage'], 'not_requested')
        self.assertNotIn('|', result['presentationMarkdown'])

    def test_display_rounding_is_allocated_without_changing_raw_values(self):
        result = module.calculate(source([1499, 1499, 1499]), {'groups': [
            {'start': i, 'end': i + 1} for i in range(3)]})
        self.assertEqual([g['displayKilometers'] for g in result['groups']], [2, 1, 1])
        self.assertEqual(result['stepDistanceMeters'], '4497')

    def test_nodes_compute_fraction_but_do_not_prove_city_location(self):
        result = module.calculate(source([1000, 2000]), {'nodes': [{'label': '地点待核实', 'afterStep': 1}]})
        self.assertTrue(result['nodes'][0]['fractionOfSourceTotal'].startswith('0.3333'))
        self.assertIn('requires_source_location_evidence', result['nodes'][0]['locationStatus'])

    def test_map_envelope_and_actual_alternatives(self):
        bundle = json.loads(source([1000, 2000]))
        route = bundle["sources"][0]["value"]
        payload = {"paths": [route]}
        value = {"schema": "agentloop.mcpToolResult/v1", "text": json.dumps(payload)}
        bundle["sources"][0]["value"] = value
        run = lambda selection: module.calculate(json.dumps(bundle).encode(), selection)
        self.assertEqual(run({})["distanceMeters"], "3000")
        payload["paths"].append(dict(route, duration=3600))
        value["raw"] = {"structuredContent": payload}
        for invalid in [{}, {"routeIndex": -1}, {"routeIndex": 2}, {"routeIndex": True}, {"routePath": []}]:
            with self.assertRaises(ValueError):
                run(invalid)
        self.assertEqual(run({"routeIndex": 1})["durationSeconds"], "3600")
        value["isError"] = True
        with self.assertRaises(ValueError):
            run({"routeIndex": 1})

    def test_group_names_and_roads_are_grounded_in_the_selected_steps(self):
        bundle = json.loads(source([1000, 2000]))
        first, last = bundle["sources"][0]["value"]["steps"]
        first.update(road="起点立交", instruction="沿起点立交途径G30连霍高速、大桥")
        last.update(road="终点隧道", instruction="沿G30连霍高速行驶")
        content = json.dumps(bundle).encode()
        group = {"start": 0, "end": 2}
        result = module.calculate(content, {"groups": [group]})
        self.assertEqual(result["roads"], ["G30连霍高速"])
        self.assertEqual(result["groups"][0]["label"], "起点立交 → 终点隧道")
        with self.assertRaises(ValueError):
            module.calculate(content, {"groups": [dict(group, label="虚构城市")]})

    def test_road_groups_share_the_same_coverage_and_rounding_contract(self):
        for names, bounds in [
            (["", "G2京沪高速", "隧道", "G2京沪高速出口", "G42沪蓉高速", ""], [(0,4),(4,6)]),
            (["", "主街", "", "主街", "南路", "南路"], [(0,4),(4,6)]),
            (["", ""], [(0,2)]),
        ]:
            bundle = json.loads(source([1300] * len(names)))
            for step, name in zip(bundle["sources"][0]["value"]["steps"], names):
                step["road"] = name
            content = json.dumps(bundle).encode()
            auto = module.calculate(content, {"groups":"by_road"})
            custom = module.calculate(content, {"groups":[{"start":a,"end":b} for a,b in bounds]})
            self.assertEqual(auto["groups"], custom["groups"])
            self.assertEqual(auto["presentationMarkdown"], custom["presentationMarkdown"])
        for bad in [[], "guess", None]:
            with self.assertRaises(ValueError):
                module.calculate(content, {"groups":bad})

    def test_malformed_identity_numeric_and_index_values_are_rejected(self):
        for distances in [[float('nan')], [-1], [True]]:
            with self.assertRaises(ValueError):
                module.calculate(source(distances), {})
        with self.assertRaises(ValueError):
            module.calculate(source([1]), {'sourceIndex': -1})
        with self.assertRaises(ValueError):
            module.calculate(json.dumps({'distance': 1}).encode(), {})


if __name__ == '__main__':
    unittest.main()
