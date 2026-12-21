from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool
from sqlalchemy.orm import Session
from app.models import Base, User, PartyTable, PartyMembership, Character
from app.routers.gm import create_gm_router
from unittest.mock import patch
import unittest
from app.routers.gm import CombatStepRequest
class AutomaticOpportunity(unittest.TestCase):
    def run_step(self, condition=None, two=False, roll=1, hp=40, shield=None):
        engine=create_engine('sqlite://',connect_args={'check_same_thread':False},poolclass=StaticPool)
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            db.add(User(id=1,email="test@example.test",hashed_password="none"))
            db.add_all([User(id=2,email="owner@example.test",hashed_password="none"),Character(id=1,user_id=1,name="Элира",level=4),Character(id=2,user_id=1,name="Торен",level=4),Character(id=3,user_id=2,name="Варис",level=3),PartyTable(id=1,title="Зал стражи",token="demo",owner_user_id=2,settings={"combat":{"scene_grid":{"opportunity_attacks":True,"grid_size_ft":5}}}),PartyMembership(id=1,user_id=1,table_id=1,selected_character_id=1,role_in_table="player",status="active"),PartyMembership(id=2,user_id=2,table_id=1,selected_character_id=3,role_in_table="gm",status="active")])
            db.commit()
            from app.routers.gm import CombatBootstrapRequest
            endpoints={r.name:r.endpoint for r in create_gm_router(get_db=lambda: None).routes}
            from app.routers.gm import AddCombatEnemyRequest
            for name in ['Дозорный','Страж']:
                endpoints["add_combat_enemy"](1,AddCombatEnemyRequest(name=name,initiative=-10,hp_max=15,attacks=[dict(name="Копьё",attack_type="melee",reach_ft=5,damage_dice="1d6",attack_bonus=3)]),db.get(User,2),db)
            endpoints["bootstrap_combat"](table_id=1,payload=CombatBootstrapRequest(scene_preset="river-fort"),current_user=db.get(User,2),db=db)
            combat=db.get(PartyTable,1).settings["combat"]
            assert combat["scene_grid"]["backdrop"]=="river-fort" and combat["active"]
            from sqlalchemy.orm.attributes import flag_modified
            table=db.get(PartyTable,1)
            for e in table.settings['combat']['entries']:
                if e['name']=='Дозорный':e['scene_state'].update(x=70,y=20)
                if e['entry_type']=='member':e.update(hp_current=hp,hp_max=40,condition_keys=[condition] if condition else [])
                if shield and e['entry_type']=='member':
                    e.update(ac=10, spells=[dict(name='Барьер', mode='effect', level=1, cost='reaction', range_ft=5, duration_rounds=1, ac_bonus=5, blocks_projectile_tag='magic_missile')],
                             spell_slots=[dict(level=1,total=2,remaining=2)],
                             reaction_modes={'spell:effect:1:Барьер':shield})
                if e['name']=='Страж':
                    e['scene_state'].update(x=70 if two else 35,y=25 if two else 15)
                    e['condition_keys']=[]
            flag_modified(table,'settings')
            db.commit()
            player=db.get(User,1)
            request=CombatStepRequest(expected_revision=combat["revision"],entry_id="member:1",direction="w")
            with patch("app.routers.gm.random.randint",side_effect=lambda a,b: roll if b==20 else a):
                endpoints["step_combat_token"](1,request,player,db)
            result=table.settings["combat"]
            self.assertFalse(result.get("movement_reaction"))
            return result["entries"]

    def test_miss_spends_reactions(self):
        hero,first,second=self.run_step(two=True)
        self.assertEqual(hero["hp_current"],40)
        self.assertEqual(hero["scene_state"]["x"],60)
        for enemy in (first,second):
            self.assertFalse(enemy["turn_resources"]["reaction_available"])

    def test_exempt_movement(self):
        for condition in ("disengaged","invisible"):
            with self.subTest(condition=condition):
                hero,enemy,_=self.run_step(condition=condition)
                self.assertEqual(hero["scene_state"]["x"],60)
                self.assertTrue(enemy["turn_resources"]["reaction_available"])

    def test_down_stops_remaining_attacks_and_step(self):
        hero,first,second=self.run_step(two=True,roll=20,hp=1)
        self.assertEqual(hero["hp_current"],0)
        self.assertEqual(hero["scene_state"]["x"],65)
        self.assertFalse(first["turn_resources"]["reaction_available"])
        self.assertTrue(second["turn_resources"]["reaction_available"])


    def test_auto_defense(self):
        for mode,roll,used in [('auto',9,True),('off',9,False),('auto',20,False),('auto',18,False)]:
            with self.subTest(mode=mode,roll=roll):
                hero,enemy,_=self.run_step(roll=roll,shield=mode)
                self.assertEqual(hero['spell_slots'][0]['remaining'],2-int(used))
                self.assertEqual(hero['turn_resources']['reaction_available'],not used)
                self.assertEqual(hero['hp_current']==40,used)
                self.assertEqual(hero['scene_state']['x'],60)
