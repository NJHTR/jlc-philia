package com.gdjl.im.workspace.api;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.common.constant.ApiPaths;
import com.gdjl.im.workspace.dto.SearchResponse;
import com.gdjl.im.workspace.service.SearchService;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(ApiPaths.SEARCH)
public class SearchController implements SearchApi {

    private final SearchService searchService;

    public SearchController(SearchService searchService) {
        this.searchService = searchService;
    }

    @Override
    @GetMapping
    public SearchResponse search(@AuthenticationPrincipal UserEntity user, @RequestParam("q") String query) {
        return searchService.search(user.getId(), query);
    }
}