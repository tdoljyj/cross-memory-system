import importlib.util,pathlib,unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
P=ROOT/'scripts/model-program/validate_m0_foundation.py'
s=importlib.util.spec_from_file_location('m0v',P);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)

class ModelProgramM0Tests(unittest.TestCase):
    def test_full_candidate_validator(self):
        self.assertEqual(m.main(),0)

    def test_each_negative_is_rejected(self):
        cases=m.load(ROOT/'tests/fixtures/model-program-m0/negative-fixtures.json')
        for c in cases['negative_cases']:
            with self.subTest(case=c['id']):
                good,code=m.run_case(c)
                self.assertFalse(good)
                self.assertEqual(code,c['expected_error'])

    def test_each_positive_is_accepted(self):
        cases=m.load(ROOT/'tests/fixtures/model-program-m0/negative-fixtures.json')
        for c in cases['positive_cases']:
            with self.subTest(case=c['id']):
                good,code=m.run_case(c)
                self.assertTrue(good,code)

    def test_manifest_surface_is_closed(self):
        manifest=m.load(m.BASE/'SHA256SUMS.json')
        self.assertEqual(set(x['path'] for x in manifest['files']),m.expected_manifest_paths())

    def test_gate_definition_set_digest_is_exact(self):
        registry=m.load(m.BASE/'registries/GateDefinitionRegistry.json')
        basis=[{k:d[k] for k in ('gate_id','definition_version','content_digest','object_type')} for d in registry['gate_definitions']]
        self.assertEqual(m.object_digest(basis),registry['gate_definition_set_digest'])

    def test_object_authority_registry_successor_is_rename_only(self):
        import json,tempfile
        up=m.BASE/'upstream'
        pred=up/'ObjectAuthorityRegistry_model_program_v1_20260918.json'
        pred_sha='b89bb15a047cd59390428e86d33e8e2fc59d3a83954c68c2393d0e5b3dc4f3cc'
        self.assertEqual(m.sha(pred),pred_sha)
        self.assertIsNone(m.rename_successor_reason(m.OBJECT_AUTHORITY_REGISTRY,pred,pred_sha))
        succ=m.load(m.OBJECT_AUTHORITY_REGISTRY)
        with tempfile.TemporaryDirectory() as d:
            for change in (lambda v:v['authorities'].pop(),lambda v:v.update(status='CHANGED'),
                           lambda v:v['predecessor'].update(sha256='0'*64),lambda v:v.update(revision_id='X-'+v['revision_id'])):
                bad=json.loads(json.dumps(succ)); change(bad)
                path=pathlib.Path(d)/'succ.json'; path.write_text(json.dumps(bad),encoding='utf-8')
                with self.subTest(change=change):
                    self.assertIsNotNone(m.rename_successor_reason(path,pred,pred_sha))

    def test_in_place_rename_successors_restore_archived_originals(self):
        import hashlib
        record=m.load(m.M0_RENAME_SUCCESSOR)
        readback=m.load(ROOT/'archive/development/contracts/model-program/m0/evidence/ReadinessSourceLockVerification.json')
        archived={'development/contracts/model-program/m0/'+x['path']:x['expected_sha256'] for x in readback['verified_typed_inputs']}
        self.assertEqual(len(record['successors']),7)
        for e in record['successors']:
            with self.subTest(path=e['path']):
                self.assertIsNone(m.in_place_successor_reason(e,record))
                data=(ROOT/e['path']).read_bytes()
                orig=m.restore_original(data,e,record)
                self.assertNotEqual(data,orig)
                self.assertEqual(hashlib.sha256(orig).hexdigest(),archived[e['path']])
                self.assertEqual(m.git_blob_sha1(orig),e['original_git_blob_sha1'])
                again=orig
                for old,new in record['forward_mapping']: again=again.replace(old.encode(),new.encode())
                for new,old in e['digest_reverse_mapping']: again=again.replace(old.encode(),new.encode())
                self.assertEqual(again,data)

    def test_in_place_rename_successor_rejects_tampering(self):
        import copy,hashlib,shutil,tempfile
        record=m.load(m.M0_RENAME_SUCCESSOR)
        entry=next(e for e in record['successors'] if e['path'].endswith('TierSetRevision_v1_20260918.json'))
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d)
            for rel in [entry['path']]+[x['path'] for x in entry['pinned_by_snapshot']]:
                (root/rel).parent.mkdir(parents=True,exist_ok=True); shutil.copyfile(ROOT/rel,root/rel)
            self.assertIsNone(m.in_place_successor_reason(entry,record,root))
            data=(root/entry['path']).read_bytes()
            i=data.index(b'OPEN_VERSIONED_REGISTRY')
            bad=data[:i]+b'X'+data[i+1:]
            (root/entry['path']).write_bytes(bad)
            self.assertEqual(m.in_place_successor_reason(entry,record,root),'successor bytes drift')
            relisted=copy.deepcopy(entry); relisted['successor_sha256']=hashlib.sha256(bad).hexdigest(); relisted['successor_git_blob_sha1']=m.git_blob_sha1(bad)
            self.assertEqual(m.in_place_successor_reason(relisted,record,root),'successor does not map back to the original')
            (root/entry['path']).write_bytes(data)
            for change,reason in ((lambda e:e['digest_reverse_mapping'][0].__setitem__(1,'0'*64),'digest reverse pair is not a listed successor'),
                                  (lambda e:e.update(original_sha256='0'*64),'successor does not map back to the original')):
                e=copy.deepcopy(entry); change(e)
                with self.subTest(reason=reason):
                    self.assertEqual(m.in_place_successor_reason(e,record,root),reason)
            snap=root/entry['pinned_by_snapshot'][0]['path']
            snap.write_bytes(snap.read_bytes()+b' ')
            self.assertTrue(m.in_place_successor_reason(entry,record,root).startswith('pinning snapshot drift'))

    def test_unknown_validator_fails_closed(self):
        good,code=m.run_case({'validator':'does_not_exist','input':{}})
        self.assertFalse(good)
        self.assertEqual(code,'WHIMWREN_MODEL_M0_UNKNOWN_VALIDATOR')

if __name__=='__main__': unittest.main()
