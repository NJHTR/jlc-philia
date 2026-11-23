package com.gdjl.im.chat.api;

import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Method;

import org.junit.jupiter.api.Test;
import org.springframework.web.bind.annotation.PathVariable;

class ChatApiContractTest {

    @Test
    void conversationOperationsUsePathVariablesForTheirIdentifiers() throws Exception {
        assertPathVariable("detail", long.class);
        assertPathVariable("readStates", long.class);
        assertPathVariable("send", long.class);
        assertPathVariable("markRead", long.class);
    }

    private void assertPathVariable(String methodName, Class<?> identifierType) throws Exception {
        Method method = null;
        for (Method candidate : ChatApi.class.getMethods()) {
            if (candidate.getName().equals(methodName)
                    && candidate.getParameterCount() == 2 + (methodName.equals("send") ? 1 : 0)) {
                method = candidate;
                break;
            }
        }
        if (method == null) {
            throw new AssertionError("Missing ChatApi method: " + methodName);
        }
        boolean hasPathVariable = false;
        for (var parameter : method.getParameters()) {
            if (parameter.getType().equals(identifierType)) {
                hasPathVariable = parameter.isAnnotationPresent(PathVariable.class);
                break;
            }
        }
        assertTrue(hasPathVariable, methodName + " must bind its id from the request path");
    }
}
