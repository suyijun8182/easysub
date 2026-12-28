import unittest
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.models import Bundle, Category, Currency, ExchangeRate, PaymentMethod, Subscription, User
from app.routers import categories, dashboard, payment_methods, reports, users
from app.services.scheduler import _build_text
from tests import test_sync


class SubscriptionRelationTests(unittest.TestCase):
    setUpClass = classmethod(test_sync.SyncTests.setUpClass.__func__)
    make_engine = test_sync.SyncTests.make_engine
    tearDown = test_sync.SyncTests.tearDown

    def setUp(self):
        test_sync.SyncTests.setUp(self)
        for router in (categories, payment_methods, reports, dashboard, users):
            self.client.app.include_router(router.router)
        self.client.headers.update(self.headers)
        with Session(self.engine) as db:
            db.add_all([
                Category(id=1, name='personal', user_id=1),
                Category(id=2, name='private-category', user_id=2),
                Category(id=3, name='shared', is_system=True),
                Category(id=4, name='unassigned'),
                PaymentMethod(id=2, name='private-payment', user_id=2),
                PaymentMethod(id=3, name='shared-payment', is_system=True),
                Bundle(id=1, name='personal-bundle', user_id=1),
                Bundle(id=2, name='private-bundle', user_id=2),
            ])
            db.commit()

    def test_create_and_update_only_visible_relations(self):
        url = '/api/subscriptions'
        valid = {'name': 'Video', 'category_id': 3, 'payment_method_id': 3, 'bundle_id': 1}
        created = self.client.post(url, json=valid)
        self.assertEqual(created.status_code, 200, created.text)
        item = url + '/' + str(created.json()['id'])
        for field in ('category_id', 'payment_method_id', 'bundle_id'):
            for value in (2, 999):
                with self.subTest(field=field, value=value):
                    self.assertEqual(self.client.post(url, json={**valid, field: value}).status_code, 400)
                with self.subTest(update=field, value=value):
                    self.assertEqual(self.client.put(item, json={field: value}).status_code, 400)
        self.assertEqual(len(self.client.get(url).json()), 1)
        changed = self.client.put(item, json={'category_id': 1, 'payment_method_id': None})
        self.assertEqual(changed.json()['category_id'], 1)
        self.assertIsNone(changed.json()['payment_method_id'])

    def test_preference_order_rejects_foreign_and_unknown_categories(self):
        self.assertEqual(self.client.patch('/api/me', json={'category_order': [3, 1]}).status_code, 200)
        for value in (2, 4, 999):
            with self.subTest(value=value):
                r = self.client.patch('/api/me', json={'category_order': [1, value]})
                self.assertEqual(r.status_code, 400)
        self.assertEqual(self.client.get('/api/auth/me').json()['category_order'], [3, 1])

    def test_legacy_links_are_hidden_without_blocking_unrelated_edits(self):
        links = dict(category_id=2, payment_method_id=2, bundle_id=2)
        with Session(self.engine) as db:
            db.get(User, 1).category_order = [2, 3, 1]
            db.add(Subscription(id=1, user_id=1, name='Video', last_renewed_at=date.today(),
                                next_renewal_date=date.today(), **links))
            db.commit()
            with self.subTest(source='reminder'):
                self.assertNotIn('private-', _build_text(db, db.get(Subscription, 1), db.get(User, 1), 0))
        edited = self.client.put('/api/subscriptions/1', json={'name': 'Edited', **links})
        self.assertEqual(edited.status_code, 200, edited.text)
        with Session(self.engine) as db:
            sub = db.get(Subscription, 1)
            self.assertEqual((sub.name, sub.category_id, sub.payment_method_id, sub.bundle_id), ('Edited', 2, 2, 2))
        for url in ('reports/insights', 'reports/recent-payments', 'reports/category-detail',
                    'reports/export.csv', 'subscriptions/export.csv', 'categories', 'payment-methods', 'backup/export'):
            with self.subTest(source=url):
                response = self.client.get('/api/' + url)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertNotIn('private-', response.text)
        backup = self.client.get('/api/backup/export').json()
        for source, row in (
            ('edit', edited.json()), ('list', self.client.get('/api/subscriptions').json()[0]),
            ('report', self.client.get('/api/reports/ranking').json()[0]),
            ('dashboard', self.client.get('/api/dashboard').json()['recent'][0]),
            ('backup', backup['subscriptions'][0]),
        ):
            with self.subTest(source=source):
                self.assertEqual([row[field] for field in links], [None, None, None])
        self.assertEqual(backup['user']['category_order'], [3, 1])
        self.assertEqual(self.client.get('/api/auth/me').json()['category_order'], [3, 1])
        self.assertEqual({c['id'] for c in backup['categories']}, {1, 3})

    def test_backup_excludes_other_users_manual_rates(self):
        base = settings.exchange_api_base.upper()
        with Session(self.engine) as db:
            db.add_all([
                Currency(code='MINE', name='My points', user_id=1, is_custom=True),
                Currency(code='OTHER', name='Private points', user_id=2, is_custom=True),
                ExchangeRate(base=base, quote='MINE', rate=2),
                ExchangeRate(base=base, quote='OTHER', rate=3),
                ExchangeRate(base=base, quote='USD', rate=1),
            ])
            db.commit()
        backup = self.client.get('/api/backup/export').json()
        self.assertEqual(backup['rates'], {'MINE': 2, 'USD': 1})

    def test_csv_matches_only_personal_or_preset_categories(self):
        r = self.client.post('/api/subscriptions/import-csv', json={
            'content': 'name,category\nA,private-category\nB,shared\n'})
        self.assertEqual(r.status_code, 200, r.text)
        with Session(self.engine) as db:
            rows = db.scalars(select(Subscription).order_by(Subscription.name)).all()
            self.assertEqual(db.get(Category, rows[0].category_id).user_id, 1)
            self.assertEqual(rows[1].category_id, 3)
