import json
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch
from sqlalchemy import event, select
from sqlalchemy.orm import Session
from tests import test_sync
from app.models import User, Subscription, Category, NotificationLog, SyncRecord, SyncState
from app.routers import backup
from app.security import create_access_token
from app.services import notify, sync


V1_SUB = {
    'name': 'Legacy', 'amount': 3.5, 'currency': 'USD', 'billing_type': 'recurring',
    'cycle': 'month', 'cycle_count': 1, 'start_date': '2025-01-15', 'next_renewal_date': '2025-02-15',
}


class SQLiteBackupTests(unittest.TestCase):
    setUpClass = classmethod(test_sync.SyncTests.setUpClass.__func__)
    setUp = test_sync.SyncTests.setUp
    tearDown = test_sync.SyncTests.tearDown

    def make_engine(self):
        engine = test_sync.SyncTests.make_engine(self)
        @event.listens_for(engine, 'connect')
        def foreign_keys(conn, _):
            conn.execute('PRAGMA foreign_keys=ON')
        return engine

    def test_mysql_shaped_backup_restores_entities_notifications_and_sync(self):
        fixture = json.loads((Path(__file__).parent / 'fixtures/mysql-backup-debug27.json').read_text(encoding='utf-8'))
        with Session(self.engine) as db:
            db.get(User, 1).is_admin = True
            db.commit()
        r = self.client.post('/api/backup/import-all', headers=self.headers, json={'data': fixture})
        self.assertEqual(r.status_code, 200, r.text)
        with Session(self.engine) as db:
            user = db.scalar(select(User).where(User.username == 'migrated'))
            subs = db.scalars(select(Subscription).where(Subscription.user_id == user.id)).all()
            cats = db.scalars(select(Category).where(Category.user_id == user.id)).all()
            self.assertEqual((len(subs), len(cats)), (1, 1))
            self.assertEqual((subs[0].category_id, subs[0].amount, subs[0].billing_anchor_day), (cats[0].id, 19.99, 31))
            self.assertEqual(subs[0].next_renewal_date, date(2027, 2, 28))
            self.assertEqual(notify.load_config(user)['telegram']['chat_id'], '123')
            sync.capture(db, user.id)
            db.commit()
            records = db.scalars(select(SyncRecord).where(SyncRecord.user_id == user.id)).all()
            self.assertEqual(len(records), 4)
            self.assertEqual({r.kind for r in records}, {'subscriptions', 'categories', 'preferences', 'notification-config'})
            record = next(r for r in records if r.kind == 'subscriptions')
            self.assertEqual(sync.decode(record.payload)['billing_anchor_day'], 31)

    def test_delete_subscription_with_notification_under_foreign_keys(self):
        r = self.client.post('/api/subscriptions', headers=self.headers, json={'name': '有提醒记录'})
        sid = r.json()['id']
        with Session(self.engine) as db:
            db.add(NotificationLog(subscription_id=sid, user_id=1, days_before=1, status='sent'))
            db.commit()
        r = self.client.request('DELETE', f'/api/subscriptions/{sid}', headers=self.headers, json={'password': 'test-password'})
        self.assertEqual(r.status_code, 200, r.text)
        with Session(self.engine) as db:
            self.assertIsNone(db.get(Subscription, sid))
            self.assertEqual(db.scalars(select(NotificationLog)).all(), [])

    def _seed_original(self):
        with Session(self.engine) as db:
            user = db.get(User, 1)
            user.is_admin = True
            db.add(Subscription(id=1, user_id=1, name='Original'))
            db.flush()
            db.add(NotificationLog(subscription_id=1, user_id=1, days_before=1, status='sent'))
            db.commit()
            self.version = user.auth_version

    def _assert_original(self):
        with Session(self.engine) as db:
            self.assertEqual(db.get(User, 1).auth_version, self.version)
            self.assertEqual(db.scalars(select(Subscription.name)).all(), ['Original'])
            self.assertEqual(db.scalars(select(NotificationLog.subscription_id)).all(), [1])
            self.assertEqual(db.get(SyncState, 1).epoch, self.cap['epoch'])

    def test_full_restore_preflights_every_block(self):
        self._seed_original()
        first = {'user': {'username': 'alice'}, 'subscriptions': []}
        user = {'username': 'bob'}
        invalid = [
            {'user': user}, {'user': user, 'subscriptions': None}, {'user': user, 'subscriptions': {}},
            None, [], {}, {'subscriptions': []}, {'user': [], 'subscriptions': []}, {'user': {}, 'subscriptions': []},
            {'user': {'username': 123}, 'subscriptions': []},
            {'user': {'username': '  '}, 'subscriptions': []}, first,
            {'user': user, 'subscriptions': [None]}, {'user': user, 'subscriptions': [{}]},
            {'user': user, 'subscriptions': [V1_SUB, {**V1_SUB, 'start_date': '2025-02-29'}]},
            {'user': user, 'subscriptions': [{**V1_SUB, 'amount': False}]},
            {'user': user, 'subscriptions': [{**V1_SUB, 'cycle_count': 2**31}]},
        ]
        for key in ('name', 'amount', 'currency', 'billing_type', 'cycle', 'cycle_count', 'start_date'):
            invalid.append({'user': user, 'subscriptions': [{k: v for k, v in V1_SUB.items() if k != key}]})
        writes = []

        @event.listens_for(self.engine, 'before_cursor_execute')
        def track_writes(conn, cursor, statement, params, context, many):
            if context.isinsert or context.isupdate or context.isdelete:
                writes.append(statement)

        for block in invalid:
            with self.subTest(block=block):
                r = self.client.post('/api/backup/import-all', headers=self.headers,
                                     json={'data': {'users': [first, block]}, 'replace': True})
                self.assertEqual(r.status_code, 400, r.text)
                self.assertEqual(writes, [])
                self._assert_original()

    def test_personal_import_preflights_subscriptions(self):
        self._seed_original()
        for changes in ({'name': None}, {'amount': 'bad'}, {'amount': 'NaN'}, {'currency': None},
                        {'cycle_count': None}, {'cycle': 1}, {'billing_type': None},
                        {'next_renewal_date': 'bad'}, {'billing_anchor_day': 32}, {'created_at': 'bad'}):
            with self.subTest(changes=changes):
                data = {'subscriptions': [V1_SUB, {**V1_SUB, **changes}]}
                r = self.client.post('/api/backup/import', headers=self.headers, json={'data': data, 'replace': True})
                self.assertEqual(r.status_code, 400, r.text)
                self._assert_original()

    def test_exported_legacy_rows_can_always_be_restored(self):
        legacy = ({'cycle': 'monthly'}, {'cycle_count': 0}, {'cycle_count': -1}, {'name': ' '}, {'currency': ''})
        with Session(self.engine) as db:
            db.get(User, 1).is_admin = True
            db.add_all(Subscription(user_id=1, **{'name': 'x', 'start_date': date(2026, 1, 31), **row}) for row in legacy)
            db.commit()
        data = self.client.get('/api/backup/export', headers=self.headers).json()
        for url, body in (('import', data), ('import-all', {'users': [{**data, 'user': {'username': 'alice'}}]})):
            with self.subTest(url=url):
                r = self.client.post('/api/backup/' + url, headers=self.headers, json={'data': body, 'replace': True})
                self.assertEqual(r.status_code, 200, r.text)
                with Session(self.engine) as db:
                    subs = db.scalars(select(Subscription)).all()
                    self.assertEqual(len(subs), len(legacy))
                    self.assertTrue(all(s.cycle_count == 1 and s.name.strip() and s.currency for s in subs))
                    version = db.get(User, 1).auth_version
                self.headers = {'Authorization': 'Bearer ' + create_access_token(1, version)}

    def test_full_restore_rolls_back_mid_write(self):
        self._seed_original()
        data = {'users': [
            {'user': {'username': 'alice'}, 'subscriptions': []},
            {'user': {'username': 'bob'}, 'subscriptions': [V1_SUB]},
        ]}
        with Session(self.engine) as db:
            restore = backup._restore_entities

            def fail_second(db, user, block, replace):
                if user.id == 2:
                    self.assertIsNone(db.get(Subscription, 1))
                    raise RuntimeError('simulated write failure')
                return restore(db, user, block, replace)

            with patch.object(backup, '_restore_entities', side_effect=fail_second):
                with self.assertRaises(backup.HTTPException) as raised:
                    backup.import_all(backup.ImportAllIn(data=data, replace=True), db.get(User, 1), db)
            self.assertEqual(raised.exception.status_code, 500)
            self.assertIn('simulated write failure', raised.exception.detail)
            self.assertFalse(db.in_transaction())
        self._assert_original()

    def test_full_restore_accepts_empty_list_and_v1_subscription(self):
        self._seed_original()
        data = {'users': [
            {'user': {'username': 'alice'}, 'subscriptions': []},
            {'user': {'username': 'bob'}, 'subscriptions': [V1_SUB]},
        ]}
        r = self.client.post('/api/backup/import-all', headers=self.headers, json={'data': data, 'replace': True})
        self.assertEqual(r.status_code, 200, r.text)
        with Session(self.engine) as db:
            sub = db.scalars(select(Subscription)).one()
            self.assertEqual((sub.user_id, sub.name, sub.start_date), (2, 'Legacy', date(2025, 1, 15)))
            self.assertEqual(db.scalars(select(NotificationLog)).all(), [])
