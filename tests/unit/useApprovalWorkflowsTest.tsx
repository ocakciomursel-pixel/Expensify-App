import {act, renderHook} from '@testing-library/react-native';

import OnyxListItemProvider from '@components/OnyxListItemProvider';

import useApprovalWorkflows from '@hooks/useApprovalWorkflows';

import {convertApprovalWorkflowRulesToWorkflows, convertPolicyEmployeesToApprovalWorkflows} from '@libs/WorkflowUtils';

import CONST from '@src/CONST';
import ONYXKEYS from '@src/ONYXKEYS';
import type {Policy} from '@src/types/onyx';
import type {PolicyEmployeeList} from '@src/types/onyx/PolicyEmployee';

import React from 'react';
import Onyx from 'react-native-onyx';

import createRandomPolicy from '../utils/collections/policies';
import createMock from '../utils/createMock';
import {localeCompare} from '../utils/TestHelper';
import waitForBatchedUpdates from '../utils/waitForBatchedUpdates';

const POLICY_ID = 'policy123';
const OWNER_EMAIL = 'owner@mail.com';
const SUBMITTER_EMAIL = 'submitter@mail.com';
const APPROVER_EMAIL = 'approver@mail.com';
const RULE_ERROR_TIMESTAMP = '1';

const buildEmployee = (email: string, submitsTo: string) => ({email, submitsTo, role: CONST.POLICY.ROLE.USER});

/** The default workflow only: everyone submits to the owner, who is the final approver. */
const DEFAULT_WORKFLOW_EMPLOYEES: PolicyEmployeeList = {
    [OWNER_EMAIL]: {email: OWNER_EMAIL, role: CONST.POLICY.ROLE.ADMIN},
    [SUBMITTER_EMAIL]: buildEmployee(SUBMITTER_EMAIL, OWNER_EMAIL),
    [APPROVER_EMAIL]: buildEmployee(APPROVER_EMAIL, OWNER_EMAIL),
};

/** A custom workflow on top of the default one: one member submits to a non-owner approver. */
const CUSTOM_WORKFLOW_EMPLOYEES: PolicyEmployeeList = {
    ...DEFAULT_WORKFLOW_EMPLOYEES,
    [SUBMITTER_EMAIL]: buildEmployee(SUBMITTER_EMAIL, APPROVER_EMAIL),
};

const buildPolicy = (policy: Partial<Policy>): Policy => ({
    ...createRandomPolicy(1, CONST.POLICY.TYPE.CORPORATE),
    id: POLICY_ID,
    owner: OWNER_EMAIL,
    approver: OWNER_EMAIL,
    role: CONST.POLICY.ROLE.ADMIN,
    areWorkflowsEnabled: true,
    ...policy,
});

const HR_BASIC_CONNECTIONS: Array<[string, NonNullable<Policy['connections']>]> = [
    ['TriNet', createMock<NonNullable<Policy['connections']>>({zenefits: {config: {approvalMode: CONST.ZENEFITS.APPROVAL_MODE.BASIC, finalApprover: APPROVER_EMAIL}}})],
    ['Gusto', createMock<NonNullable<Policy['connections']>>({gusto: {config: {approvalMode: CONST.GUSTO.APPROVAL_MODE.BASIC, finalApprover: APPROVER_EMAIL}}})],
    [
        'Merge HR',
        createMock<NonNullable<Policy['connections']>>({[CONST.POLICY.CONNECTIONS.NAME.MERGE_HR]: {config: {approvalMode: CONST.MERGE.APPROVAL_MODE.BASIC, finalApprover: APPROVER_EMAIL}}}),
    ],
];

/** Build the index-keyed object shape, the rules API uses for lists */
const indexMap = <T,>(...values: T[]): Record<string, T> => Object.fromEntries(values.map((value, index) => [String(index), value]));

/**
 * Write the pair of rules (submit -> forward, approve -> finalize) that describes a `submitters -> approver`
 * workflow, the way the `MULTIPLE_APPROVERS` builder does. Nothing is written to `employeeList`, which is exactly
 * why `approvalMode` stays stale for these workspaces.
 */
const createApprovalWorkflowRules = async (submitters: string[], approver: string) => {
    await Onyx.set(`${ONYXKEYS.COLLECTION.RULE}rule1`, {
        scope: CONST.RULES.SCOPE.POLICY,
        scopeID: POLICY_ID,
        triggers: indexMap(CONST.RULES.TRIGGERS.REPORT_SUBMIT),
        filters: {operator: CONST.SEARCH.SYNTAX_OPERATORS.EQUAL_TO, left: CONST.SEARCH.SYNTAX_FILTER_KEYS.FROM, right: submitters},
        actions: indexMap({name: CONST.RULES.ACTIONS.FORWARD_TO, approver}),
    });
    await Onyx.set(`${ONYXKEYS.COLLECTION.RULE}rule2`, {
        scope: CONST.RULES.SCOPE.POLICY,
        scopeID: POLICY_ID,
        triggers: indexMap(CONST.RULES.TRIGGERS.REPORT_APPROVE),
        filters: {
            operator: CONST.SEARCH.SYNTAX_OPERATORS.AND,
            left: {operator: CONST.SEARCH.SYNTAX_OPERATORS.EQUAL_TO, left: CONST.SEARCH.SYNTAX_FILTER_KEYS.FROM, right: submitters},
            right: {operator: CONST.SEARCH.SYNTAX_OPERATORS.EQUAL_TO, left: CONST.SEARCH.SYNTAX_FILTER_KEYS.TO, right: approver},
        },
        actions: indexMap({name: CONST.RULES.ACTIONS.APPROVE_REPORT}),
    });
};

function Wrapper({children}: {children: React.ReactNode}) {
    return <OnyxListItemProvider>{children}</OnyxListItemProvider>;
}

const renderApprovalWorkflows = async (policy: Policy) => {
    const hook = renderHook(() => useApprovalWorkflows(policy), {wrapper: Wrapper});
    await act(async () => {
        await waitForBatchedUpdates();
    });
    return hook;
};

describe('useApprovalWorkflows', () => {
    beforeAll(() => {
        Onyx.init({keys: ONYXKEYS});
    });

    beforeEach(async () => {
        await Onyx.clear();
        await Onyx.set(ONYXKEYS.SESSION, {email: OWNER_EMAIL, accountID: 1});
        await Onyx.set(ONYXKEYS.BETAS, []);
        await waitForBatchedUpdates();
    });

    it('does not show custom-rule errors or pending approvers on an HR Basic workflow that already has one card', async () => {
        // Given an HR Basic workspace with one valid employee workflow and leftover custom rule feedback.
        await Onyx.set(ONYXKEYS.BETAS, [CONST.BETAS.MULTIPLE_APPROVERS]);
        await createApprovalWorkflowRules([OWNER_EMAIL, SUBMITTER_EMAIL, APPROVER_EMAIL], APPROVER_EMAIL);
        await Onyx.merge(`${ONYXKEYS.COLLECTION.RULE}rule1`, {
            pendingAction: CONST.RED_BRICK_ROAD_PENDING_ACTION.UPDATE,
            errors: {[RULE_ERROR_TIMESTAMP]: 'The old custom workflow could not be saved'},
        });
        const policy = buildPolicy({
            employeeList: {
                [OWNER_EMAIL]: buildEmployee(OWNER_EMAIL, APPROVER_EMAIL),
                [SUBMITTER_EMAIL]: buildEmployee(SUBMITTER_EMAIL, APPROVER_EMAIL),
                [APPROVER_EMAIL]: buildEmployee(APPROVER_EMAIL, APPROVER_EMAIL),
            },
            connections: createMock<NonNullable<Policy['connections']>>({
                zenefits: {config: {approvalMode: CONST.ZENEFITS.APPROVAL_MODE.BASIC, finalApprover: APPROVER_EMAIL}},
            }),
        });

        // When the hook reads the HR-managed workflow, custom rules no longer govern its state.
        const {result} = await renderApprovalWorkflows(policy);

        // Then even a fix that merely collapses duplicate cards would still need to remove this unrelated feedback.
        expect(result.current.filteredApprovalWorkflows).toHaveLength(1);
        expect(result.current.filteredApprovalWorkflows[0].errors).toBeUndefined();
        expect(result.current.filteredApprovalWorkflows[0].pendingAction).toBeUndefined();
        expect(result.current.approverPendingActionByMemberEmail).toEqual({});
        expect(result.current.shouldUseApprovalWorkflowRules).toBe(false);
    });

    describe.each(HR_BASIC_CONNECTIONS)('%s Basic approval', (_name, connections) => {
        it.each([false, true])('uses one final approver and preserves employee data when the rules beta is %s', async (hasBeta) => {
            // Given the reviewer's mock state, including old employee routing after a mode change.
            await Onyx.set(ONYXKEYS.BETAS, hasBeta ? [CONST.BETAS.MULTIPLE_APPROVERS] : []);
            const policy = buildPolicy({
                approvalMode: CONST.POLICY.APPROVAL_MODE.ADVANCED,
                connections,
                employeeList: {
                    [OWNER_EMAIL]: buildEmployee(OWNER_EMAIL, OWNER_EMAIL),
                    [SUBMITTER_EMAIL]: buildEmployee(SUBMITTER_EMAIL, APPROVER_EMAIL),
                    [APPROVER_EMAIL]: {...buildEmployee(APPROVER_EMAIL, OWNER_EMAIL), forwardsTo: OWNER_EMAIL},
                },
            });
            const originalEmployees = structuredClone(policy.employeeList);

            // When both direct builders and the hook read HR Basic instead of those legacy routes.
            const {result, unmount} = await renderApprovalWorkflows(policy);
            for (const convert of [convertPolicyEmployeesToApprovalWorkflows, convertApprovalWorkflowRulesToWorkflows]) {
                const converted = convert({policy, personalDetails: {}, localeCompare, rules: {}});
                expect(converted.approvalWorkflows).toHaveLength(1);
                expect(converted.approvalWorkflows[0].approvers.map((approver) => approver.email)).toEqual([APPROVER_EMAIL]);
                expect(converted.approvalWorkflows[0].members.map((member) => member.email).sort()).toEqual(Object.keys(originalEmployees ?? {}).sort());
            }

            // Then every surface agrees, and no render has changed the HR-owned Onyx object.
            expect(result.current.filteredApprovalWorkflows).toHaveLength(1);
            expect(result.current.enforcedApprovalWorkflows[0].members).toHaveLength(3);
            expect(result.current.filteredApprovalWorkflows[0].approvers).toHaveLength(1);
            expect(result.current.isAdvanceApproval).toBe(false);
            expect(result.current.shouldUseApprovalWorkflowRules).toBe(false);
            expect(policy.employeeList).toEqual(originalEmployees);
            unmount();
        });
    });

    it('keeps failed custom rule feedback when HR uses Custom approval', async () => {
        // Given a failed rule save on a workspace where Custom mode still delegates routing to rules.
        await Onyx.set(ONYXKEYS.BETAS, [CONST.BETAS.MULTIPLE_APPROVERS]);
        await createApprovalWorkflowRules([OWNER_EMAIL, SUBMITTER_EMAIL, APPROVER_EMAIL], APPROVER_EMAIL);
        const errors = {[RULE_ERROR_TIMESTAMP]: 'The custom workflow could not be saved'};
        await Onyx.merge(`${ONYXKEYS.COLLECTION.RULE}rule1`, {pendingAction: CONST.RED_BRICK_ROAD_PENDING_ACTION.UPDATE, errors});
        const policy = buildPolicy({
            employeeList: DEFAULT_WORKFLOW_EMPLOYEES,
            connections: createMock<NonNullable<Policy['connections']>>({zenefits: {config: {approvalMode: CONST.ZENEFITS.APPROVAL_MODE.CUSTOM}}}),
        });

        // When the hook selects the Custom workflow source.
        const {result} = await renderApprovalWorkflows(policy);

        // Then the Basic fix has not hidden an error on a rule that still owns the routing.
        expect(result.current.shouldUseApprovalWorkflowRules).toBe(true);
        expect(result.current.filteredApprovalWorkflows.some((workflow) => workflow.errors?.[RULE_ERROR_TIMESTAMP] === errors[RULE_ERROR_TIMESTAMP])).toBe(true);
        expect(result.current.approverPendingActionByMemberEmail[SUBMITTER_EMAIL]).toBe(CONST.RED_BRICK_ROAD_PENDING_ACTION.UPDATE);
    });

    it('reports an advanced approval for a beta workspace whose custom workflow only exists in the rules, even though approvalMode is stale', async () => {
        // The reported bug: under `MULTIPLE_APPROVERS` the workflow is written only to the `RULE` collection, so
        // `approvalMode` is never promoted to ADVANCED and the old flag-based gate hid the Approver row.
        await Onyx.set(ONYXKEYS.BETAS, [CONST.BETAS.MULTIPLE_APPROVERS]);
        await createApprovalWorkflowRules([SUBMITTER_EMAIL], APPROVER_EMAIL);
        const policy = buildPolicy({employeeList: DEFAULT_WORKFLOW_EMPLOYEES, approvalMode: CONST.POLICY.APPROVAL_MODE.BASIC});

        const {result} = await renderApprovalWorkflows(policy);

        expect(result.current.filteredApprovalWorkflows.length).toBeGreaterThan(1);
        expect(result.current.isAdvanceApproval).toBe(true);
    });

    it('reports no advanced approval when a Control workspace only has the default workflow, even if approvalMode says ADVANCED', async () => {
        // This is the freshly-upgraded-workspace case: `approvalMode` is ADVANCED but no custom workflow was ever created.
        const policy = buildPolicy({employeeList: DEFAULT_WORKFLOW_EMPLOYEES, approvalMode: CONST.POLICY.APPROVAL_MODE.ADVANCED});

        const {result} = await renderApprovalWorkflows(policy);

        expect(result.current.filteredApprovalWorkflows).toHaveLength(1);
        expect(result.current.isAdvanceApproval).toBe(false);
    });

    it('reports an advanced approval for a non-beta Control workspace whose employee list describes a custom workflow', async () => {
        const policy = buildPolicy({employeeList: CUSTOM_WORKFLOW_EMPLOYEES, approvalMode: CONST.POLICY.APPROVAL_MODE.ADVANCED});

        const {result} = await renderApprovalWorkflows(policy);

        expect(result.current.filteredApprovalWorkflows.length).toBeGreaterThan(1);
        expect(result.current.isAdvanceApproval).toBe(true);
    });

    it('reports no advanced approval for a non-Control workspace with a custom workflow', async () => {
        const policy = buildPolicy({
            type: CONST.POLICY.TYPE.TEAM,
            employeeList: CUSTOM_WORKFLOW_EMPLOYEES,
            approvalMode: CONST.POLICY.APPROVAL_MODE.ADVANCED,
        });

        const {result} = await renderApprovalWorkflows(policy);

        expect(result.current.isAdvanceApproval).toBe(false);
    });
});
