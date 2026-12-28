import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import router from '../routes/account-management.routes.js';
import User from '../models/User.js';

test('account directory applies role boundaries and invalidates old sessions on a role change', async () => {
  const mongo = await MongoMemoryServer.create();
  let server;
  try {
    process.env.JWT_SECRET = 'local-account-directory-test';
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    const add = async (fullName, role) => (await User.collection.insertOne({
      fullName, role, email: fullName.toLowerCase().replaceAll(' ', '.') + '@example.test',
      password: 'hidden fixture value', isActive: true, isVerified: true, accountStatus: 'verified'
    })).insertedId;
    const superAdmin = await add('Super Admin', 'Admin');
    const admin = await add('Regular Admin', 'Admin');
    const teacher = await add('Teacher One', 'Teacher');
    const guard = await add('Guard One', 'Security');
    const principal = await add('Principal One', 'Principal');
    const parent = await add('Parent One', 'Parent');
    process.env.GURUKUL_SUPER_ADMIN_IDS = String(superAdmin);

    const app = express().use(express.json()).use(router);
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const call = async (id, role, path, payload, roleRevision) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method: payload ? 'PATCH' : 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + jwt.sign({ id: String(id), role, roleRevision }, process.env.JWT_SECRET)
        },
        body: payload ? JSON.stringify(payload) : undefined
      });
      return { status: response.status, data: await response.json() };
    };
    assert.equal((await call(principal, 'Principal', '/directory')).status, 403);
    const directory = await call(admin, 'Admin', '/directory');
    assert.equal(directory.data.totalMatches, 5);
    assert.equal(directory.data.roles.includes('Parent'), false);
    assert.equal('Parent' in directory.data.counts, false);
    assert.equal(directory.data.accounts.some(account => account._id === String(parent)), false);
    assert.equal((await call(admin, 'Admin', '/directory?search=Parent%20One')).data.totalMatches, 0);
    const list = await call(admin, 'Admin', '/directory?role=Teacher&search=Teacher%20One');
    assert.equal(list.status, 200);
    assert.equal(list.data.accounts.length, 1);
    assert.equal(list.data.counts.Security, 1);
    assert.equal(list.data.counts['Super Admin'], 1);
    assert.equal(list.data.counts.Admin, 1);
    assert.equal(list.data.accounts[0].email, 'teacher.one@example.test');
    assert.equal(list.data.accounts[0].password, undefined);
    assert.equal((await call(admin, 'Admin', '/directory?search=.%2A')).data.totalMatches, 0);
    assert.equal((await call(admin, 'Admin', '/directory/' + teacher + '/role', { role: 'Admin', currentRole: 'Teacher' })).status, 403);
    assert.equal((await call(superAdmin, 'Admin', '/directory/' + superAdmin + '/role', { role: 'Teacher', currentRole: 'Admin' })).status, 403);
    assert.equal((await call(admin, 'Admin', '/directory/' + teacher + '/role', { role: 'Security', currentRole: 'Teacher' })).status, 200);
    assert.equal((await call(teacher, 'Teacher', '/directory')).status, 401);
    assert.equal((await call(admin, 'Admin', '/directory/' + teacher + '/role', { role: 'HOD', currentRole: 'Teacher' })).status, 409);
    assert.equal((await call(superAdmin, 'Admin', '/directory/' + guard + '/role', { role: 'Admin', currentRole: 'Security' })).status, 200);
    const promoted = await User.findById(guard);
    assert.equal((await call(guard, 'Admin', '/directory', undefined, promoted.roleChangedAt.getTime())).status, 200);
  } finally {
    delete process.env.GURUKUL_SUPER_ADMIN_IDS;
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
