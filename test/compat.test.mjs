import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-compat-'))
process.env.DSH_HOME=home
const {probeLayout}=await import('../lib/compat.js')
const check=(r,name)=>r.checks.find((c)=>c.name===name).ok
test('空环境视为正常',()=>{const r=probeLayout();assert.equal(r.ok,true);assert.equal(r.readOnly,false)})
test('sessions 是文件时判为未知',()=>{const h2=fs.mkdtempSync(path.join(os.tmpdir(),'uc-c2-'));process.env.DSH_HOME=h2;fs.writeFileSync(path.join(h2,'sessions'),'x');const r=probeLayout();assert.equal(r.ok,false);assert.equal(r.readOnly,true);assert.equal(check(r,'sessions'),false);fs.rmSync(h2,{recursive:true,force:true})})
test('workspace.json 坏 JSON 判为未知',()=>{const h3=fs.mkdtempSync(path.join(os.tmpdir(),'uc-c3-'));process.env.DSH_HOME=h3;fs.mkdirSync(path.join(h3,'storages'),{recursive:true});fs.writeFileSync(path.join(h3,'storages','workspace.json'),'{bad');const r=probeLayout();assert.equal(r.ok,false);assert.equal(check(r,'workspace-json'),false);fs.rmSync(h3,{recursive:true,force:true})})
test('未知字段不视为坏布局',()=>{const h4=fs.mkdtempSync(path.join(os.tmpdir(),'uc-c4-'));process.env.DSH_HOME=h4;fs.mkdirSync(path.join(h4,'storages'),{recursive:true});fs.writeFileSync(path.join(h4,'storages','workspace.json'),JSON.stringify({schemaVersion:9,tables:{}}));assert.equal(probeLayout().ok,true);fs.rmSync(h4,{recursive:true,force:true});process.env.DSH_HOME=home})
